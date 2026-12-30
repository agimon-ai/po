import { mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path, { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { nodeProfileHost } from '../../src/container/index.js';
import { bindProfileHost, ProfileService } from '../../src/services/ProfileService.js';

bindProfileHost(nodeProfileHost());
let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'profile-lease-test-'));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('profile storage without a file lease', () => {
  it('ignores a lock file left by an older build, whoever its holder was', async () => {
    const first = new ProfileService({ profilesDirectory: root, strictStorage: true }, path);
    await first.create({ name: 'work', browserType: 'chromium' });
    await first.saveStorageState('work', { cookies: [], origins: [] });
    await writeFile(
      join(root, 'work', '.browse-runtime.lock'),
      JSON.stringify({ token: 'x', pid: process.pid, startedAt: new Date().toISOString() }),
    );

    // A second service in the same process is the case the lease used to refuse forever.
    const second = new ProfileService({ profilesDirectory: root, strictStorage: true }, path);
    expect((await second.get('work'))?.name).toBe('work');
    expect((await second.list()).map((profile) => profile.name)).toEqual(['work']);
    expect(await second.loadStorageState('work')).toEqual({ cookies: [], origins: [] });
    await second.saveStorageState('work', { cookies: [], origins: [] });
    expect(await readdir(join(root, 'work'))).toContain('.browse-runtime.lock');
  });
  it('rejects path traversal and symlink escapes without reading state', async () => {
    const outside = await mkdtemp(join(tmpdir(), 'profile-outside-test-'));
    try {
      await symlink(outside, join(root, 'escape'));
      const service = new ProfileService({ profilesDirectory: root, strictStorage: true }, path);
      for (const name of ['../escape', '/absolute', '.', '..', 'a/b', 'escape']) {
        await expect(service.get(name)).rejects.toThrow();
      }
      await service.create({ name: 'work', browserType: 'chromium' });
      const state = join(root, 'work', 'storage-state.json');
      await writeFile(join(outside, 'state'), '{"cookies":[]}');
      await symlink(join(outside, 'state'), state);
      await expect(service.loadStorageState('work')).rejects.toThrow('Unsafe');
      await expect(service.saveStorageState('work', { cookies: [] })).rejects.toThrow('Unsafe');
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  it('writes restrictive atomic state and preserves previous bytes on serialization failure', async () => {
    const service = new ProfileService({ profilesDirectory: root, strictStorage: true }, path);
    await service.create({ name: 'work', browserType: 'chromium' });
    await service.saveStorageState('work', { cookies: [], origins: [] });
    const file = join(root, 'work', 'storage-state.json');
    const old = await readFile(file, 'utf8');
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    await expect(service.saveStorageState('work', circular)).rejects.toThrow();
    expect(await readFile(file, 'utf8')).toBe(old);
    expect((await readdir(join(root, 'work'))).some((name) => name.endsWith('.tmp'))).toBe(false);
    expect((await stat(root)).mode & 0o777).toBe(0o700);
    expect((await stat(join(root, 'work'))).mode & 0o777).toBe(0o700);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect((await stat(join(root, 'work', 'profile.json'))).mode & 0o777).toBe(0o600);
    await writeFile(file, '{broken');
    await expect(service.loadStorageState('work')).rejects.toThrow('invalid');
    expect(await readFile(file, 'utf8')).toBe('{broken');
  });
});
