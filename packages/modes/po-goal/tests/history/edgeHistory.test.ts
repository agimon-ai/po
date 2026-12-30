import { FileError, type FileSystem } from '@agimon-ai/po-core/platform';
import { Effect, Path } from 'effect';
import { describe, expect, it } from 'vitest';

import { GoalHistoryService } from '../../src/services/history';
import { GOAL_HISTORY_MAX_BYTES, GOAL_HISTORY_MAX_ENTRIES } from '../../src/services/history/historyPolicy';
import { GoalHistoryStore } from '../../src/services/historyStore/index.edge';
const testPath = Effect.runSync(Effect.provide(Path.Path, Path.layer));

function memoryFiles() {
  const files = new Map<string, Uint8Array>();
  let readFailure: FileError | undefined;
  let renameFailure = false;
  const ok = <T>(value: T) => ({ ok: true as const, value });
  const missing = (filePath: string) => ({
    ok: false as const,
    error: new FileError({ code: 'not_found', message: 'missing', path: filePath }),
  });
  const fileSystem = {
    cwd: '/workspace',
    async openBinaryReader(filePath: string) {
      if (readFailure) return { ok: false as const, error: readFailure };
      const bytes = files.get(filePath);
      if (!bytes) return missing(filePath);
      return ok({
        async info() {
          return ok({ size: bytes.length, mtimeMs: 0 });
        },
        async read(offset: number, length: number) {
          return ok(bytes.slice(offset, offset + length));
        },
        async close() {
          return ok(undefined);
        },
      });
    },
    async createDir() {
      return ok(undefined);
    },
    async writeFile(filePath: string, content: string | Uint8Array) {
      const bytes = typeof content === 'string' ? new TextEncoder().encode(content) : content;
      if (bytes.length > GOAL_HISTORY_MAX_BYTES) throw new Error('DO file too large');
      files.set(filePath, bytes);
      return ok(undefined);
    },
    async renameFile(source: string, destination: string) {
      if (renameFailure)
        return {
          ok: false as const,
          error: new FileError({ code: 'permission_denied', message: 'rename refused', path: source }),
        };
      const bytes = files.get(source);
      if (!bytes) return missing(source);
      files.set(destination, bytes);
      files.delete(source);
      return ok(undefined);
    },
    async remove(filePath: string) {
      files.delete(filePath);
      return ok(undefined);
    },
  } as unknown as FileSystem;
  return {
    files,
    fileSystem,
    refuseReads: () => {
      readFailure = new FileError({ code: 'permission_denied', message: 'read refused' });
    },
    refuseRenames: () => {
      renameFailure = true;
    },
  };
}

const entry = (id: string, time = 0) => ({
  id,
  objective: `objective-${id}`,
  status: 'complete' as const,
  archivedAt: new Date(time).toISOString(),
});

describe('edge Goal history', () => {
  it('persists across stores, merges concurrent archives, and isolates child sessions', async () => {
    const { fileSystem } = memoryFiles();
    const first = new GoalHistoryStore(testPath, fileSystem, 'parent');
    const recreated = await GoalHistoryStore.create('/workspace', { path: testPath, fileSystem, sessionId: 'parent' });
    const child = new GoalHistoryStore(testPath, fileSystem, 'child/../parent');
    await Promise.all([first.archive(entry('a')), recreated.archive(entry('b', 1)), first.archive(entry('a'))]);
    expect((await recreated.list()).map(({ id }) => id)).toEqual(['b', 'a']);
    expect((await first.readDocument()).revision).toBe(2);
    expect(await child.list()).toEqual([]);
    expect(child.filePath).not.toBe(first.filePath);
    expect(child.filePath).not.toContain('..');
  });

  it('keeps tombstones after recreation and creates fresh restart identities', async () => {
    const { fileSystem } = memoryFiles();
    const store = new GoalHistoryStore(testPath, fileSystem, 'session', () => new Date(1000));
    await store.archive({ ...entry('a'), budget: 5000, criteria: [{ id: 'c1', text: 'Tests pass' }], lastScore: 9 });
    expect((await store.list())[0]).toMatchObject({ criteria: [{ id: 'c1', text: 'Tests pass' }], lastScore: 9 });
    const restart = await new GoalHistoryService(store).restart('a');
    expect(restart).toMatchObject({ historyId: 'a', objective: 'objective-a', budget: 5000 });
    expect(restart.goalId).not.toBe('a');
    await store.remove('a');
    const recreated = new GoalHistoryStore(testPath, fileSystem, 'session');
    await expect(recreated.archive(entry('a'))).rejects.toThrow('explicitly removed');
    expect((await recreated.readDocument()).tombstones).toEqual([{ id: 'a', removedAt: new Date(1000).toISOString() }]);
    expect(await recreated.list()).toEqual([]);
  });

  it('quarantines malformed and foreign history and recovers with an empty document', async () => {
    const { fileSystem, files } = memoryFiles();
    const store = new GoalHistoryStore(testPath, fileSystem, 'session');
    for (const text of ['{ malformed', '{"version":1,"repositoryIdentity":"another-session"}']) {
      files.set(store.filePath, new TextEncoder().encode(text));
      await expect(store.list()).rejects.toThrow('quarantined');
      expect(files.has(store.filePath)).toBe(false);
      expect([...files.keys()].some((filePath) => filePath.startsWith(store.corruptDirectory))).toBe(true);
      expect(await store.list()).toEqual([]);
    }
  });

  it('rejects oversized writes without changing the prior document', async () => {
    const { fileSystem, files } = memoryFiles();
    const store = new GoalHistoryStore(testPath, fileSystem, 'session');
    await store.archive(entry('a'));
    const before = files.get(store.filePath);
    await expect(store.archive({ ...entry('large'), objective: 'x'.repeat(GOAL_HISTORY_MAX_BYTES) })).rejects.toThrow(
      '1 MiB',
    );
    expect(files.get(store.filePath)).toBe(before);
    expect([...files.keys()]).toEqual([store.filePath]);
    expect((await store.list()).map(({ id }) => id)).toEqual(['a']);
  });

  it('bounds reads and quarantines an oversized stored document', async () => {
    const { fileSystem, files } = memoryFiles();
    const store = new GoalHistoryStore(testPath, fileSystem, 'session');
    files.set(store.filePath, new Uint8Array(GOAL_HISTORY_MAX_BYTES + 1));
    await expect(store.list()).rejects.toThrow('quarantined');
    expect(files.has(store.filePath)).toBe(false);
  });

  it('preserves the original on read failures and removes temporary files after a failed rename', async () => {
    const memory = memoryFiles();
    const store = new GoalHistoryStore(testPath, memory.fileSystem, 'session');
    await store.archive(entry('a'));
    memory.refuseRenames();
    await expect(store.archive(entry('b'))).rejects.toThrow('rename refused');
    expect([...memory.files.keys()]).toEqual([store.filePath]);
    expect((await store.list()).map(({ id }) => id)).toEqual(['a']);
    memory.refuseReads();
    await expect(store.list()).rejects.toThrow('read refused');
    expect([...memory.files.keys()]).toEqual([store.filePath]);
  });

  it('fails closed when quarantine cannot rename the original', async () => {
    const memory = memoryFiles();
    const store = new GoalHistoryStore(testPath, memory.fileSystem, 'session');
    memory.files.set(store.filePath, new TextEncoder().encode('bad'));
    memory.refuseRenames();
    await expect(store.list()).rejects.toThrow('rename refused');
    expect(memory.files.has(store.filePath)).toBe(true);
  });

  it('prunes oldest entries and validates boundaries', async () => {
    const { fileSystem } = memoryFiles();
    const store = new GoalHistoryStore(testPath, fileSystem, 'session');
    for (let index = 0; index < GOAL_HISTORY_MAX_ENTRIES + 1; index += 1)
      await store.archive(entry(String(index), index));
    const entries = await store.list();
    expect(entries).toHaveLength(GOAL_HISTORY_MAX_ENTRIES);
    expect(entries.some(({ id }) => id === '0')).toBe(false);
    await expect(store.archive({ ...entry('bad'), objective: null! })).rejects.toThrow('malformed');
    await expect(store.remove('')).rejects.toThrow('requires an id');
    await expect(GoalHistoryStore.create('/workspace', { path: testPath })).rejects.toThrow('session storage');
    expect(() => new GoalHistoryStore(testPath, fileSystem, '')).toThrow('session id');
  });
});
