import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { NodeExecutionEnv, nodeGuardedFiles } from '@agimon-ai/po-host-node';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { openGuardedFile } from '../../src/services/guardedFile';
import { replaceRootBoundFile } from '../../src/services/platformFiles/rootBoundReplace';

const digest = (bytes: string | Uint8Array): string => createHash('sha256').update(bytes).digest('hex');
let base: string;
let root: string;
const save = (bytes = 'replacement', expectedSha256 = digest('original'), signal?: AbortSignal) =>
  replaceRootBoundFile({
    path,
    root,
    relativePath: 'folder/file',
    bytes: Buffer.from(bytes),
    expectedSha256,
    maxBytes: 100,
    signal,
    guardedFiles: nodeGuardedFiles,
  });

beforeEach(async () => {
  base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'root-save-')));
  root = path.join(base, 'workspace');
  await fs.mkdir(path.join(root, 'folder'), { recursive: true });
  await fs.writeFile(path.join(root, 'folder/file'), 'original', { mode: 0o640 });
});
afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(base, { recursive: true, force: true });
});

describe('root-bound replacement on real files', () => {
  it('roundtrips text and binary and preserves mode', async () => {
    expect(await save()).toBe(digest('replacement'));
    const bytes = Uint8Array.from([0, 255, 128, 13, 10]);
    expect(
      await replaceRootBoundFile({
        path,
        root,
        relativePath: 'folder/file',
        bytes,
        expectedSha256: digest('replacement'),
        maxBytes: 100,
        guardedFiles: nodeGuardedFiles,
      }),
    ).toBe(digest(bytes));
    expect(await fs.readFile(path.join(root, 'folder/file'))).toEqual(Buffer.from(bytes));
    expect((await fs.stat(path.join(root, 'folder/file'))).mode & 0o777).toBe(0o640);
    expect(await fs.readdir(path.join(root, 'folder'))).toEqual(['file']);
  });

  it('refuses stale digests and serialises parallel saves with one winner', async () => {
    await expect(save('no', digest('stale'))).rejects.toMatchObject({ status: 409 });
    expect(await fs.readFile(path.join(root, 'folder/file'), 'utf8')).toBe('original');
    const results = await Promise.allSettled([save('first'), save('second')]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.find((result) => result.status === 'rejected')).toMatchObject({ reason: { status: 409 } });
  });

  it('refuses traversal, symlinks, missing targets and oversize writes without mutation', async () => {
    for (const relativePath of ['../folder/file', 'folder/../folder/file', '/etc/passwd', 'missing', 'folder']) {
      await expect(
        replaceRootBoundFile({
          path,
          root,
          relativePath,
          bytes: Buffer.from('no'),
          expectedSha256: digest('original'),
          maxBytes: 100,
          guardedFiles: nodeGuardedFiles,
        }),
      ).rejects.toThrow();
    }
    await fs.symlink(path.join(root, 'folder/file'), path.join(root, 'link'));
    await expect(
      replaceRootBoundFile({
        path,
        root,
        relativePath: 'link',
        bytes: Buffer.from('no'),
        expectedSha256: digest('original'),
        maxBytes: 100,
        guardedFiles: nodeGuardedFiles,
      }),
    ).rejects.toThrow();
    await expect(save('x'.repeat(101))).rejects.toMatchObject({ status: 413 });
    expect(await fs.readFile(path.join(root, 'folder/file'), 'utf8')).toBe('original');
  });

  it('refuses the blocker parent-symlink swap before exclusive temp creation, leaving outside untouched', async () => {
    const outside = path.join(base, 'outside');
    await fs.mkdir(outside);
    await fs.writeFile(path.join(outside, 'file'), 'outside original');
    const open = fs.open.bind(fs);
    let swapped = false;
    vi.spyOn(fs, 'open').mockImplementation(async (...args: Parameters<typeof fs.open>) => {
      if (!swapped && String(args[0]).endsWith('.tmp')) {
        swapped = true;
        await fs.rename(path.join(root, 'folder'), path.join(root, 'moved'));
        await fs.symlink(outside, path.join(root, 'folder'));
      }
      return open(...args);
    });
    await expect(save()).rejects.toThrow();
    expect(swapped).toBe(true);
    expect(await fs.readFile(path.join(outside, 'file'), 'utf8')).toBe('outside original');
    expect(await fs.readFile(path.join(root, 'moved/file'), 'utf8')).toBe('original');
    expect(await fs.readdir(path.join(root, 'moved'))).toEqual(['file']);
    expect(await fs.readdir(outside)).toEqual(['file']);
  });

  it('uses the injected filesystem without guarded files and serialises stale saves', async () => {
    const fileSystem = new NodeExecutionEnv({ cwd: root });
    const options = {
      path,
      root,
      relativePath: 'folder/file',
      bytes: Buffer.from('replacement'),
      expectedSha256: digest('original'),
      maxBytes: 100,
      fileSystem,
    };
    const results = await Promise.allSettled([replaceRootBoundFile(options), replaceRootBoundFile(options)]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.find((result) => result.status === 'rejected')).toMatchObject({ reason: { status: 409 } });
    expect(await fs.readFile(path.join(root, 'folder/file'), 'utf8')).toBe('replacement');
    for (const relativePath of ['../outside', 'D:relative', 'D:/absolute', '\\\\host\\share\\file']) {
      await expect(replaceRootBoundFile({ ...options, relativePath })).rejects.toMatchObject({ status: 403 });
    }
    await expect(replaceRootBoundFile({ ...options, bytes: Buffer.alloc(101) })).rejects.toMatchObject({ status: 413 });
    await expect(replaceRootBoundFile({ ...options, relativePath: 'missing' })).rejects.toThrow();
    const controller = new AbortController();
    controller.abort();
    await expect(replaceRootBoundFile({ ...options, signal: controller.signal })).rejects.toThrow();
    expect(await fs.readdir(path.join(root, 'folder'))).toEqual(['file']);
  });

  it('fails if the reopened target is not the inode it wrote', async () => {
    const rename = fs.rename.bind(fs);
    vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      await rename(from, to);
      // Another same-user writer replaces the leaf after our rename, before our guarded reopen.
      await fs.unlink(to);
      await fs.writeFile(to, 'another writer');
    });
    await expect(save()).rejects.toMatchObject({ status: 403 });
    expect(await fs.readFile(path.join(root, 'folder/file'), 'utf8')).toBe('another writer');
    expect(await fs.readdir(path.join(root, 'folder'))).toEqual(['file']);
  });

  it('honours abort after writing and fsyncing the temp but before rename, and cleans up', async () => {
    const controller = new AbortController();
    const open = fs.open.bind(fs);
    vi.spyOn(fs, 'open').mockImplementation(async (...args: Parameters<typeof fs.open>) => {
      const handle = await open(...args);
      if (String(args[0]).endsWith('.tmp')) {
        const sync = handle.sync.bind(handle);
        vi.spyOn(handle, 'sync').mockImplementation(async () => {
          await sync();
          controller.abort();
        });
      }
      return handle;
    });
    await expect(save('replacement', digest('original'), controller.signal)).rejects.toThrow();
    expect(await fs.readFile(path.join(root, 'folder/file'), 'utf8')).toBe('original');
    expect(await fs.readdir(path.join(root, 'folder'))).toEqual(['file']);
  });

  it('refuses without a host filesystem and guarded opens refuse without guarded files', async () => {
    await expect(
      replaceRootBoundFile({
        path,
        root,
        relativePath: 'folder/file',
        bytes: Buffer.from('x'),
        expectedSha256: digest('original'),
        maxBytes: 100,
      }),
    ).rejects.toThrow('requires the host filesystem');
    await expect(openGuardedFile(undefined, path.join(root, 'folder/file'))).rejects.toThrow('not supported');
  });
});
