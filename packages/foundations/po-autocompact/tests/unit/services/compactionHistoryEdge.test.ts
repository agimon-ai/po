import type { FileSystem } from '@agimon-ai/po-core/platform';
import { Effect, Path } from 'effect';
import { expect, it, vi } from 'vitest';

import { mirrorCompactionHistory } from '../../../src/services/compactionHistory';
import type { CompactionPolicyEntry } from '../../../src/services/compactionPolicy';

const artifactPath = Effect.runSync(Effect.provide(Path.Path, Path.layer));

// Match the edge build's artifact variants, without a Node filesystem fallback.
vi.mock('../../../../../foundations/po-artifact/src/services/artifactFiles/customRoot', () =>
  vi.importActual('../../../../../foundations/po-artifact/src/services/artifactFiles/customRoot.edge'),
);
vi.mock('@agimon-ai/po-artifact/artifactFiles', async () => ({
  ...(await vi.importActual('../../../../../foundations/po-artifact/src/constants/artifacts')),
  ...(await vi.importActual('../../../../../foundations/po-artifact/src/services/artifactFiles/index.edge')),
}));

const entries = [
  { type: 'compaction', id: 'entry', timestamp: 1000, summary: 'edge summary', tokensBefore: 20, retainedTail: [] },
] as CompactionPolicyEntry[];

it('writes and prunes through the injected edge filesystem only after reading ownership', async () => {
  const files = new Map<string, string>();
  const ok = (value?: unknown) => ({ ok: true, value });
  const close = vi.fn();
  const fs = {
    createDir: async () => ok(),
    readTextFile: async (path: string) => ok(files.get(path)),
    writeFile: async (path: string, text: string) => ok(files.set(path, text)),
    listDir: async (dir: string) =>
      ok(
        [...files.keys()]
          .filter((path) => path.startsWith(`${dir}/`))
          .map((path) => ({ path, name: path.split('/').at(-1), kind: 'file' })),
      ),
    fileInfo: async (path: string) => ok({ kind: files.has(path) ? 'file' : 'directory' }),
    openBinaryReader: async (path: string) => {
      const bytes = new TextEncoder().encode(files.get(path));
      return ok({
        info: async () => ok({ size: bytes.length }),
        read: async (offset: number, length: number) => ok(bytes.slice(offset, offset + length)),
        close,
      });
    },
    remove: async (path: string) => ok(files.delete(path)),
  } as unknown as FileSystem;
  const root = '/session';
  await mirrorCompactionHistory(artifactPath, root, entries, fs);
  expect(files.get('/session/compaction/epoch-1/summary.md')).toContain('edge summary');
  const foreign = '/session/compaction/epoch-1/checkpoint-1.md';
  files.set(foreign, 'personal note');
  await mirrorCompactionHistory(artifactPath, root, [], fs);
  expect(close).toHaveBeenCalledTimes(2);
  expect([...files]).toEqual([[foreign, 'personal note']]);
});

it('reports unavailable storage on edge rather than writing to local disk', async () => {
  await expect(mirrorCompactionHistory(artifactPath, '/session', entries)).rejects.toMatchObject({ status: 404 });
  await expect(mirrorCompactionHistory(artifactPath, '/session', [])).resolves.toBeUndefined();
});
