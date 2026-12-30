import { join, resolve } from 'node:path';

import { expect, it } from 'vitest';
import { createTestHarness, experimental_readRawConfig } from 'wrangler';

import type { VfsEntry } from '../src/composition/vfsJournal';

it('recovers after workerd abort, refuses dirty eviction and restores from R2', async () => {
  const fixtureRoot = join(import.meta.dirname, 'computer');
  const packageRoot = resolve(import.meta.dirname, '..');
  const { env: _env, ...rawConfig } = experimental_readRawConfig({
    config: join(fixtureRoot, 'vfsJournal.jsonc'),
  }).rawConfig;
  const server = createTestHarness({
    root: fixtureRoot,
    workers: [
      {
        config: {
          ...rawConfig,
          alias: {
            ...rawConfig.alias,
            'virtual:po-worker-crypto': resolve(packageRoot, 'workerCrypto.ts'),
            'virtual:po-worker-async-context': resolve(packageRoot, 'workerAsyncContext.ts'),
          },
        },
      },
    ],
  });
  try {
    await server.listen();
    const response = await server.fetch('/');
    if (!response.ok) throw new Error((await response.text()).slice(0, 1000));
    const { seed, written, moved, deleted, stale, recreated, pending, dirty } = (await response.json()) as {
      seed: VfsEntry[];
      written: VfsEntry;
      moved: VfsEntry;
      deleted: VfsEntry;
      recreated: VfsEntry;
      stale: boolean;
      pending: VfsEntry[];
      dirty: boolean;
    };
    expect(seed).toHaveLength(3);
    expect(written).toMatchObject({ kind: 'file', size: 5, dirty: 1 });
    expect(moved.inode).toBe(written.inode);
    expect(deleted).toMatchObject({ kind: 'deleted', dirty: 1 });
    let rev = seed.find((row) => row.path === written.path)!.vfs_rev;
    for (const row of [written, moved, deleted, recreated]) {
      expect(row.vfs_rev).toBeGreaterThan(rev);
      rev = row.vfs_rev;
    }
    expect(stale).toBe(false);
    expect(dirty).toBe(true);
    expect(pending).toContainEqual(recreated);
    expect(pending).toContainEqual(expect.objectContaining({ path: written.path, kind: 'deleted' }));
    expect(pending).toContainEqual(expect.objectContaining({ path: '/workspace/src', kind: 'deleted' }));
    expect(pending).toContainEqual(expect.objectContaining({ path: '/workspace/dst', kind: 'dir' }));

    // Drop the local isolate without flushing. No shutdown callback is involved.
    await server.getWorker('po-vfs-journal-test').evictDurableObject('TEST', { name: 'test' });
    expect(await (await server.fetch('/abort')).text()).toBe('aborted');
    const recovered = await server.fetch('/recover');
    if (!recovered.ok) throw new Error((await recovered.text()).slice(0, 1000));
    const result = (await recovered.json()) as { next: VfsEntry; pending: VfsEntry[] };
    expect(result).toMatchObject({
      restored: 'committed before abort',
      dirty: false,
      mode: 0o700,
      sameTime: true,
      hardLink: true,
      link: 'dst/a',
      empty: [],
      deleted: 'deleted',
      root: ['alias', 'data', 'dst', 'empty', 'link'],
      next: { path: recreated.path, dirty: 1 },
    });
    for (const row of pending.filter((row) => row.path !== recreated.path)) expect(result.pending).toContainEqual(row);
    const committed = result.pending.find((row) => row.path === recreated.path)!;
    expect(committed.dirty).toBe(1);
    expect(committed.vfs_rev).toBeGreaterThan(rev);
    expect(result.next.vfs_rev).toBeGreaterThan(committed.vfs_rev);
  } finally {
    await server.close();
  }
});
