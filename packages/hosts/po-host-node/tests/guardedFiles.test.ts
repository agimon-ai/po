import fs, { type FileHandle } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { nodeGuardedFiles } from '../src/services/guardedFiles';

// The driver returns Node's own handle; the tests use its wider surface.
const openGuardedFile = async (filePath: string, options?: { write?: boolean; root?: string }): Promise<FileHandle> =>
  (await nodeGuardedFiles.open(filePath, options)) as unknown as FileHandle;

let directory: string;
let filePath: string;

beforeEach(async () => {
  directory = await fs.mkdtemp(path.join(os.tmpdir(), 'po-guarded-file-'));
  filePath = path.join(directory, 'file.txt');
  await fs.writeFile(filePath, 'held');
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await fs.rm(directory, { recursive: true, force: true });
});

describe('nodeGuardedFiles.open', () => {
  it('returns a readable descriptor, accepting a legitimate parent alias', async () => {
    const alias = path.join(directory, 'alias');
    await fs.symlink(directory, alias);
    const handle = await openGuardedFile(path.join(alias, 'file.txt'), { root: directory });
    try {
      expect(await handle.readFile('utf8')).toBe('held');
    } finally {
      await handle.close();
    }
  });

  it('opens one inode for reading and writing without truncating at open', async () => {
    const handle = await openGuardedFile(filePath, { write: true, root: directory });
    try {
      expect(await handle.readFile('utf8')).toBe('held');
      await handle.write('new', 0, 'utf8');
      await handle.truncate(3);
      expect(await fs.readFile(filePath, 'utf8')).toBe('new');
    } finally {
      await handle.close();
    }
  });

  it('rejects a final symlink even when its target is inside the allowed root', async () => {
    const link = path.join(directory, 'link');
    await fs.symlink(filePath, link);
    await expect(openGuardedFile(link, { root: directory })).rejects.toThrow();
  });

  it('refuses an outside parent before opening a descriptor', async () => {
    const allowed = path.join(directory, 'allowed');
    await fs.mkdir(allowed);
    const open = vi.spyOn(fs, 'open');
    await expect(openGuardedFile(filePath, { root: allowed })).rejects.toThrow('leaves its allowed directory');
    expect(open).not.toHaveBeenCalled();
  });

  it('rejects a non-regular descriptor and closes it', async () => {
    const handle = await fs.open(directory, fs.constants.O_RDONLY);
    const close = vi.spyOn(handle, 'close');
    vi.spyOn(fs, 'open').mockResolvedValueOnce(handle);
    await expect(openGuardedFile(directory)).rejects.toThrow('cannot be safely accessed');
    expect(close).toHaveBeenCalledOnce();
  });

  it('rejects a replacement inode and closes the descriptor', async () => {
    const handle = await fs.open(filePath, fs.constants.O_RDONLY);
    const close = vi.spyOn(handle, 'close');
    await fs.rename(filePath, `${filePath}.old`);
    await fs.writeFile(filePath, 'replacement');
    vi.spyOn(fs, 'open').mockResolvedValueOnce(handle);
    await expect(openGuardedFile(filePath)).rejects.toThrow('cannot be safely accessed');
    expect(close).toHaveBeenCalledOnce();
  });

  it('rejects multiply-linked write targets without changing them', async () => {
    await fs.link(filePath, `${filePath}.other`);
    await expect(openGuardedFile(filePath, { write: true })).rejects.toThrow('cannot be safely accessed');
    expect(await fs.readFile(filePath, 'utf8')).toBe('held');
  });

  it('checks the Linux descriptor path instead of trusting a restored name', async () => {
    const handle = await fs.open(filePath, fs.constants.O_RDONLY);
    const close = vi.spyOn(handle, 'close');
    const realpath = fs.realpath.bind(fs);
    vi.stubGlobal('process', { ...process, platform: 'linux' });
    vi.spyOn(fs, 'open').mockResolvedValueOnce(handle);
    vi.spyOn(fs, 'realpath').mockImplementation(async (candidate) => {
      if (candidate === `/proc/self/fd/${handle.fd}`) return '/outside/file.txt';
      return await realpath(candidate);
    });
    await expect(openGuardedFile(filePath)).rejects.toThrow('cannot be safely accessed');
    expect(close).toHaveBeenCalledOnce();
  });

  it('fails closed on unsupported hosts', async () => {
    vi.stubGlobal('process', { ...process, platform: 'win32' });
    await expect(openGuardedFile(filePath)).rejects.toThrow('not supported');
  });
});

const createExclusive = async (root: string, target: string, bytes: Uint8Array): Promise<void> => {
  expect(nodeGuardedFiles.createExclusive).toBeTypeOf('function');
  await nodeGuardedFiles.createExclusive!(root, target, bytes);
};

describe('nodeGuardedFiles.createExclusive', () => {
  it('creates missing parents, writes bytes with mode 0644, and syncs the descriptor', async () => {
    const canonicalRoot = await fs.realpath(directory);
    const target = path.join(canonicalRoot, 'a', 'b', 'new.txt');
    const payload = new TextEncoder().encode('hello');
    const originalOpen = fs.open.bind(fs);
    let synced = 0;
    vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
      const handle = await originalOpen(...args);
      if (typeof args[0] === 'string' && args[0].endsWith('new.txt')) {
        const originalSync = handle.sync.bind(handle);
        vi.spyOn(handle, 'sync').mockImplementation(async () => {
          synced += 1;
          await originalSync();
        });
      }
      return handle;
    });
    await createExclusive(canonicalRoot, target, payload);
    expect(await fs.readFile(target, 'utf8')).toBe('hello');
    expect((await fs.lstat(target)).mode & 0o777).toBe(0o644);
    expect(synced).toBe(1);
  });

  it('rejects an existing file with EEXIST without modifying it', async () => {
    const canonicalRoot = await fs.realpath(directory);
    const target = path.join(canonicalRoot, 'file.txt');
    await expect(createExclusive(canonicalRoot, target, new TextEncoder().encode('other'))).rejects.toMatchObject({
      code: 'EEXIST',
    });
    expect(await fs.readFile(target, 'utf8')).toBe('held');
  });

  it('rejects a symlink at the target path with EEXIST without following it', async () => {
    const canonicalRoot = await fs.realpath(directory);
    const link = path.join(canonicalRoot, 'link.txt');
    await fs.symlink(path.join(canonicalRoot, 'file.txt'), link);
    await expect(createExclusive(canonicalRoot, link, new TextEncoder().encode('other'))).rejects.toMatchObject({
      code: 'EEXIST',
    });
    expect(await fs.readFile(path.join(canonicalRoot, 'file.txt'), 'utf8')).toBe('held');
  });

  it('rejects a non-canonical root with ELOOP', async () => {
    const canonicalRoot = await fs.realpath(directory);
    const alias = path.join(canonicalRoot, 'alias');
    await fs.symlink(canonicalRoot, alias);
    await expect(createExclusive(alias, path.join(alias, 'new.txt'), new Uint8Array([1]))).rejects.toMatchObject({
      code: 'ELOOP',
    });
  });

  it('rejects relative, root-equal, dot-segment, and escaping targets with ELOOP', async () => {
    const canonicalRoot = await fs.realpath(directory);
    for (const target of [
      'relative.txt',
      canonicalRoot,
      `${canonicalRoot}/sub/../new.txt`,
      `${canonicalRoot}/./new.txt`,
      path.join(path.dirname(canonicalRoot), 'escape.txt'),
    ]) {
      await expect(createExclusive(canonicalRoot, target, new Uint8Array([1]))).rejects.toMatchObject({
        code: 'ELOOP',
      });
    }
  });

  it('rejects symlink and regular-file parent segments with ELOOP', async () => {
    const canonicalRoot = await fs.realpath(directory);
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'po-guarded-outside-'));
    try {
      const linkDir = path.join(canonicalRoot, 'link-dir');
      await fs.symlink(outside, linkDir);
      await expect(
        createExclusive(canonicalRoot, path.join(linkDir, 'x.txt'), new Uint8Array([1])),
      ).rejects.toMatchObject({
        code: 'ELOOP',
      });
      await expect(
        createExclusive(canonicalRoot, path.join(canonicalRoot, 'file.txt', 'x.txt'), new Uint8Array([1])),
      ).rejects.toMatchObject({
        code: 'ELOOP',
      });
    } finally {
      await fs.rm(outside, { recursive: true, force: true });
    }
  });

  it('rolls back and unlinks the created file when sync fails', async () => {
    const canonicalRoot = await fs.realpath(directory);
    const target = path.join(canonicalRoot, 'rollback.txt');
    const originalOpen = fs.open.bind(fs);
    let closeCalls = 0;
    vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
      const handle = await originalOpen(...args);
      if (typeof args[0] === 'string' && args[0].endsWith('rollback.txt')) {
        vi.spyOn(handle, 'sync').mockRejectedValueOnce(new Error('sync failed'));
        const originalClose = handle.close.bind(handle);
        vi.spyOn(handle, 'close').mockImplementation(async () => {
          closeCalls += 1;
          await originalClose();
        });
      }
      return handle;
    });
    await expect(createExclusive(canonicalRoot, target, new TextEncoder().encode('partial'))).rejects.toThrow(
      'sync failed',
    );
    expect(closeCalls).toBe(1);
    await expect(fs.lstat(target)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('never unlinks a replacement file during rollback', async () => {
    const canonicalRoot = await fs.realpath(directory);
    const target = path.join(canonicalRoot, 'replaced.txt');
    const originalOpen = fs.open.bind(fs);
    const unlinkSpy = vi.spyOn(fs, 'unlink');
    vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
      const handle = await originalOpen(...args);
      if (typeof args[0] === 'string' && args[0].endsWith('replaced.txt')) {
        vi.spyOn(handle, 'sync').mockImplementationOnce(async () => {
          await fs.rename(target, `${target}.old`);
          await fs.writeFile(target, 'replacement');
          throw new Error('sync failed');
        });
      }
      return handle;
    });
    await expect(createExclusive(canonicalRoot, target, new TextEncoder().encode('partial'))).rejects.toThrow(
      'sync failed',
    );
    expect(unlinkSpy).not.toHaveBeenCalled();
    expect(await fs.readFile(target, 'utf8')).toBe('replacement');
  });

  it('fails closed with ENOTSUP on unsupported hosts', async () => {
    const canonicalRoot = await fs.realpath(directory);
    vi.stubGlobal('process', { ...process, platform: 'win32' });
    await expect(
      createExclusive(canonicalRoot, path.join(canonicalRoot, 'new.txt'), new Uint8Array([1])),
    ).rejects.toMatchObject({
      code: 'ENOTSUP',
    });
  });

  it('rejects a diverged Linux descriptor path with ELOOP', async () => {
    const canonicalRoot = await fs.realpath(directory);
    const target = path.join(canonicalRoot, 'new.txt');
    const realHandle = await fs.open(canonicalRoot, fs.constants.O_RDONLY);
    const originalRealpath = fs.realpath.bind(fs);
    vi.stubGlobal('process', { ...process, platform: 'linux' });
    vi.spyOn(fs, 'open').mockResolvedValue(realHandle);
    vi.spyOn(fs, 'realpath').mockImplementation(async (candidate) => {
      if (candidate === `/proc/self/fd/${realHandle.fd}`) return '/outside';
      return await originalRealpath(candidate);
    });
    await expect(createExclusive(canonicalRoot, target, new Uint8Array([1]))).rejects.toMatchObject({
      code: 'ELOOP',
    });
  });
});
