import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { FileError, type FileSystem } from '@agimon-ai/po-core/platform';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { describe, expect, it, vi } from 'vitest';
import { parse, stringify } from 'yaml';

import { createSavedGoalsStore } from '../../../src/services/savedGoals';

const target = '/repo/.po/goals.yaml';
const ok = <T>(value: T) => ({ ok: true as const, value });
const fail = (message: string, code: 'unknown' | 'not_found' = 'unknown') => ({
  ok: false as const,
  error: new FileError({ code, message }),
});

/** Edge-like Result API, no host disk, text reads, process state or Node fs methods. */
function filesystem() {
  const files = new Map<string, Uint8Array>();
  const encode = (text: string) => new TextEncoder().encode(text);
  const put = (text: string) => files.set(target, encode(text));
  const text = () => new TextDecoder().decode(files.get(target));
  const state = {
    failWrite: false,
    failRename: false,
    failRead: false,
    afterWrite: () => {},
    afterRead: () => {},
    readBytes: 0,
    closed: 0,
  };
  const methods = {
    id: 'edge:test',
    cwd: '/repo/subdirectory',
    canonicalPath: vi.fn(async (path: string): Promise<Awaited<ReturnType<FileSystem['canonicalPath']>>> =>
      ok(path.replace(/\/$/u, '')),
    ),
    joinPath: vi.fn(async (parts: string[]) => ok(parts.join('/'))),
    openBinaryReader: vi.fn(async (path: string) => {
      if (state.failRead) return fail('permission denied');
      if (!files.has(path)) return fail('missing', 'not_found');
      return ok({
        info: async () => ok({ size: files.get(path)!.length, mtimeMs: 1 }),
        read: async (offset: number, length: number) => {
          state.readBytes += length;
          const bytes = files.get(path)!.slice(offset, offset + length);
          state.afterRead();
          return ok(bytes);
        },
        close: async () => {
          state.closed++;
          return ok(undefined);
        },
      });
    }),
    createDir: vi.fn(async () => ok(undefined)),
    writeFile: vi.fn(async (path: string, content: string | Uint8Array) => {
      files.set(path, typeof content === 'string' ? encode(content) : content);
      state.afterWrite();
      return state.failWrite ? fail('write failed') : ok(undefined);
    }),
    renameFile: vi.fn(async (source: string, destination: string) => {
      if (state.failRename) return fail('rename failed');
      files.set(destination, files.get(source)!);
      files.delete(source);
      return ok(undefined);
    }),
    remove: vi.fn(async (path: string) => {
      files.delete(path);
      return ok(undefined);
    }),
  };
  // Missing methods deliberately throw so a whole-file or host-only fallback cannot pass.
  const fs = new Proxy(methods, {
    get(object, key) {
      if (!(key in object)) throw new Error(`Unsupported filesystem method: ${String(key)}`);
      return Reflect.get(object, key);
    },
  }) as unknown as FileSystem;
  return { fs, files, put, text, state, methods, store: createSavedGoalsStore(fs, '/repo') };
}

const goal = { name: 'Ship', objective: 'Ship the feature' };

describe('saved goals store', () => {
  it('uses repoRoot rather than cwd, treats missing as empty and round-trips exact trimmed multiline text', async () => {
    const f = filesystem();
    expect(await f.store.list()).toEqual([]);
    const objective = 'First line\n\n  Keep "quotes", --tokens 4k\nstatus: raw';
    expect(await f.store.add({ name: ' Ship ', objective: `  ${objective}\n ` })).toEqual([
      { name: 'Ship', objective },
    ]);
    expect(parse(f.text())).toEqual({ goals: [{ name: 'Ship', objective }] });
    expect(await createSavedGoalsStore(f.fs, '/repo/').list()).toEqual([{ name: 'Ship', objective }]);
    expect(f.methods.joinPath).toHaveBeenCalledWith(['/repo/.po', 'goals.yaml'], expect.anything());
    expect(await f.store.remove({ name: ' Ship ' })).toEqual([]);
    expect(parse(f.text())).toEqual({ goals: [] });
  });

  it('enforces trimmed names, unique names, objective constraints and the 20-entry limit', async () => {
    const f = filesystem();
    for (const input of [
      { name: ' ', objective: 'ok' },
      { name: 'n'.repeat(61), objective: 'ok' },
      { name: 'ok', objective: ' ' },
      { name: 'ok', objective: 'x'.repeat(4001) },
      { name: 'ok', objective: 7 },
    ])
      await expect(f.store.add(input as typeof goal)).rejects.toThrow();
    expect(f.files.size).toBe(0);
    await f.store.add({ name: 'n'.repeat(60), objective: 'x'.repeat(4000) });
    await expect(f.store.add({ name: ` ${'n'.repeat(60)} `, objective: 'other' })).rejects.toThrow('already exists');
    for (let i = 1; i < 20; i++) await f.store.add({ name: `g${i}`, objective: 'ok' });
    const before = f.text();
    await expect(f.store.add(goal)).rejects.toThrow('20');
    expect(f.text()).toBe(before);
    await f.store.remove({ name: 'g1' });
    expect(await f.store.add(goal)).toHaveLength(20);
    await expect(f.store.remove({ name: ' ' })).rejects.toThrow('name');
  });

  it.each([
    '',
    'null',
    '[]',
    '{}',
    'goals: null',
    'goals: [unclosed',
    'goals: []\ngoals: []',
    'goals: []\nunknown: true',
    'goals: [null]',
    'goals: [{name: A, objective: ok, extra: true}]',
    'goals: [{name: A, objective: ok}, {name: " A ", objective: other}]',
    'goals: [{name: A, objective: 123}]',
    stringify({ goals: Array.from({ length: 21 }, (_, i) => ({ name: `g${i}`, objective: 'ok' })) }),
    stringify({ goals: [{ name: 'a', objective: 'x'.repeat(4001) }] }),
  ])('refuses malformed data without overwriting: %s', async (content) => {
    const f = filesystem();
    f.put(content);
    await expect(f.store.list()).rejects.toThrow();
    await expect(f.store.add(goal)).rejects.toThrow();
    await expect(f.store.remove({ name: 'A' })).rejects.toThrow();
    expect(f.text()).toBe(content);
    expect(f.methods.writeFile).not.toHaveBeenCalled();
  });

  it('bounds reads before allocation and detects growth during a read, closing readers', async () => {
    const f = filesystem();
    f.put('x'.repeat(1024 * 1024 + 1));
    await expect(f.store.list()).rejects.toThrow('read limit');
    expect(f.state.readBytes).toBe(0);
    expect(f.state.closed).toBe(1);
    f.put('goals: []');
    f.state.afterRead = () => f.put('goals: []\n');
    await expect(f.store.add(goal)).rejects.toThrow('changed during access');
    expect(f.state.closed).toBe(2);
    expect(f.methods.writeFile).not.toHaveBeenCalled();
  });

  it('propagates filesystem read errors and invalid UTF-8 without writing', async () => {
    const f = filesystem();
    f.state.failRead = true;
    await expect(f.store.add(goal)).rejects.toThrow('permission denied');
    f.state.failRead = false;
    f.files.set(target, new Uint8Array([255]));
    await expect(f.store.remove({ name: 'a' })).rejects.toThrow();
    expect(f.methods.writeFile).not.toHaveBeenCalled();
  });

  it('treats a missing catalog from another FileError copy as empty without creating it', async () => {
    const f = filesystem();
    class ForeignFileError extends Error {
      readonly code = 'not_found';
    }
    f.methods.openBinaryReader.mockImplementation(async () => ({
      ok: false as const,
      error: new ForeignFileError('missing') as unknown as FileError,
    }));
    expect(await f.store.list()).toEqual([]);
    expect(f.methods.writeFile).not.toHaveBeenCalled();
    expect(f.methods.createDir).not.toHaveBeenCalled();
  });

  it.each(['failWrite', 'failRename'] as const)(
    'preserves the old catalog and cleans temporary files on %s',
    async (failure) => {
      const f = filesystem();
      await f.store.add(goal);
      const before = f.text();
      f.state[failure] = true;
      await expect(f.store.add({ name: 'Other', objective: 'ok' })).rejects.toThrow('failed');
      expect(f.text()).toBe(before);
      expect([...f.files.keys()]).toEqual([target]);
      f.state[failure] = false;
      expect(await f.store.add({ name: 'Other', objective: 'ok' })).toHaveLength(2);
    },
  );

  it('shares mutation serialization between store instances and reads fresh after external edits', async () => {
    const f = filesystem();
    const other = createSavedGoalsStore({ ...f.fs, cwd: '/elsewhere' } as FileSystem, '/repo');
    await Promise.all([f.store.add(goal), other.add({ name: 'Other', objective: 'ok' })]);
    expect(await f.store.list()).toHaveLength(2);
    f.put(stringify({ goals: [{ name: 'External', objective: 'written outside the store' }] }));
    expect(await other.remove({ name: 'Ship' })).toEqual([
      { name: 'External', objective: 'written outside the store' },
    ]);
    await Promise.all([f.store.remove({ name: 'External' }), other.add(goal)]);
    expect(await f.store.list()).toEqual([goal]);
  });

  it('rechecks availability when queued and immediately before rename, cleaning staged data', async () => {
    const f = filesystem();
    let available = true;
    const assertAvailable = () => {
      if (!available) throw new Error('unavailable');
    };
    const pending = f.store.add(goal, assertAvailable);
    available = false;
    await expect(pending).rejects.toThrow('unavailable');
    expect(f.methods.writeFile).not.toHaveBeenCalled();
    available = true;
    await f.store.add(goal);
    const before = f.text();
    f.state.afterWrite = () => {
      available = false;
    };
    await expect(f.store.remove({ name: 'Ship' }, assertAvailable)).rejects.toThrow('unavailable');
    expect(f.text()).toBe(before);
    expect([...f.files.keys()]).toEqual([target]);
    f.state.afterWrite = () => {};
    available = true;
    f.state.afterRead = () => {
      available = false;
    };
    await expect(f.store.remove({ name: 'Ship' }, assertAvailable)).rejects.toThrow('unavailable');
    expect(f.text()).toBe(before);
  });

  it.each(['/repo/.po', target])('refuses canonical symlink escapes at %s before reads or writes', async (escaped) => {
    const f = filesystem();
    f.methods.canonicalPath.mockImplementation(async (path) => ok(path === escaped ? '/unrelated/file' : path));
    await expect(f.store.list()).rejects.toThrow('escapes');
    await expect(f.store.add(goal)).rejects.toThrow('escapes');
    await expect(f.store.remove({ name: 'Ship' })).rejects.toThrow('escapes');
    expect(f.methods.openBinaryReader).not.toHaveBeenCalled();
    expect(f.methods.writeFile).not.toHaveBeenCalled();
  });

  it('allows missing catalog paths, but rechecks path containment before committing', async () => {
    const f = filesystem();
    f.methods.canonicalPath.mockImplementation(async (path) =>
      path === '/repo' ? ok(path) : fail('missing', 'not_found'),
    );
    await f.store.add(goal);
    const before = f.text();
    f.state.afterWrite = () => {
      f.methods.canonicalPath.mockImplementation(async (path) => ok(path === '/repo/.po' ? '/unrelated' : path));
    };
    await expect(f.store.remove({ name: 'Ship' })).rejects.toThrow('escapes');
    expect(f.text()).toBe(before);
    expect([...f.files.keys()]).toEqual([target]);
  });

  it.each(['directory', 'file'])('rejects a real Node %s symlink outside the workspace', async (kind) => {
    const temporary = await mkdtemp(path.join(tmpdir(), 'saved-goals-'));
    try {
      const root = path.join(temporary, 'repo');
      const outside = path.join(temporary, 'outside');
      await mkdir(root);
      await mkdir(outside);
      const original = stringify({ goals: [goal] });
      await writeFile(path.join(outside, 'goals.yaml'), original);
      if (kind === 'directory') await symlink(outside, path.join(root, '.po'));
      else {
        await mkdir(path.join(root, '.po'));
        await symlink(path.join(outside, 'goals.yaml'), path.join(root, '.po/goals.yaml'));
      }
      const store = createSavedGoalsStore(createNodePlatform().env(temporary), root);
      await expect(store.list()).rejects.toThrow('escapes');
      await expect(store.add({ name: 'Other', objective: 'ok' })).rejects.toThrow('escapes');
      await expect(store.remove({ name: 'Ship' })).rejects.toThrow('escapes');
      expect(await readFile(path.join(outside, 'goals.yaml'), 'utf8')).toBe(original);
    } finally {
      await rm(temporary, { recursive: true, force: true });
    }
  });

  it('Node filesystem views share the same mutation namespace across cwd values', () => {
    const platform = createNodePlatform();
    expect(platform.env('/repo').id).toBe(platform.env('/repo/subdirectory').id);
  });
});
