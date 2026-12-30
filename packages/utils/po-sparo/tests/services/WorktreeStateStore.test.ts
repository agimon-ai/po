import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { nodeFileSystem } from '../../src/bin/nodeAdapters.js';
import type { WorktreeStateType } from '../../src/schemas/index.js';
import { ScopedFileSystem } from '../../src/services/fileSystem.js';
import { WorktreeStateStore } from '../../src/services/index.js';

const STATE: WorktreeStateType = {
  version: 1,
  profile: 'demo',
  full: false,
  coneFolders: ['libs', 'products/demo'],
  extraFolders: [],
  base: 'abc123',
  createdAt: '2026-10-31T00:00:00.000Z',
};

describe('WorktreeStateStore', () => {
  const store = new WorktreeStateStore(
    new ScopedFileSystem(nodeFileSystem, new AbortController().signal),
    new AbortController().signal,
  );
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'sparo-state-'));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('returns undefined when no state exists and round-trips written state', async () => {
    expect(await store.read(dir)).toBeUndefined();
    await store.write(dir, STATE);
    expect(await store.statePath(dir)).toBe(path.join(dir, 'sparo', 'state.json'));
    expect(await store.read(dir)).toEqual(STATE);
  });

  it('rejects corrupt and invalid state', async () => {
    await mkdir(path.join(dir, 'sparo'));
    await writeFile(await store.statePath(dir), '{not json');
    await expect(store.read(dir)).rejects.toMatchObject({ code: 'INVALID_STATE' });
    await writeFile(await store.statePath(dir), JSON.stringify({ ...STATE, version: 2 }));
    await expect(store.read(dir)).rejects.toMatchObject({ code: 'INVALID_STATE' });
  });

  it('serialises work under the lock and releases it after failures', async () => {
    let active = 0;
    let maxActive = 0;
    const work = () =>
      store.withLock(dir, async () => {
        active++;
        maxActive = Math.max(maxActive, active);
        await new Promise((resolve) => setTimeout(resolve, 60));
        active--;
      });
    await Promise.all([work(), work(), work()]);
    expect(maxActive).toBe(1);

    await expect(store.withLock(dir, () => Promise.reject(new Error('boom')))).rejects.toThrow('boom');
    expect(await store.withLock(dir, async () => 'free')).toBe('free');
  });

  it('times out when the lock is held', async () => {
    await mkdir(path.join(dir, 'sparo', 'lock'), { recursive: true });
    await expect(store.withLock(dir, async () => 'never', 50)).rejects.toMatchObject({ code: 'LOCK_TIMEOUT' });
  });
});
