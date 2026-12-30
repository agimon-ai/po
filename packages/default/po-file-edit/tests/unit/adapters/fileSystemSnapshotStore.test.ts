import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { FileSystem } from '@agimon-ai/po-core/platform';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { MAX_SNAPSHOT_BYTES } from '../../../src/constants/snapshots';
import { FileSystemSnapshotStore } from '../../../src/services/fileSystemSnapshotStore';

const nativePath = createNodePlatform().path;

let directory: string;
let files: FileSystem;
let store: FileSystemSnapshotStore;

beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'po-file-edit-fs-snapshots-'));
  files = createNodePlatform({ homeDirectory: directory }).env(directory);
  store = new FileSystemSnapshotStore(nativePath, files);
  store.initialize(path.join(directory, 'blobs'));
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(directory, { recursive: true, force: true });
});

describe('FileSystemSnapshotStore', () => {
  it('captures a file and reads it back by hash', async () => {
    const filePath = path.join(directory, 'a.ts');
    fs.writeFileSync(filePath, 'const value = 1;\n');
    const hash = await store.capture(filePath);
    expect(hash).toMatch(/^[0-9a-f]{64}$/u);
    expect(await store.read(hash as string)).toBe('const value = 1;\n');
  });

  it('captures a symbolic link to a file like the Node adapter', async () => {
    const filePath = path.join(directory, 'target.txt');
    const linkPath = path.join(directory, 'link.txt');
    fs.writeFileSync(filePath, 'linked content');
    fs.symlinkSync(filePath, linkPath);
    const hash = await store.capture(linkPath);
    expect(hash).toBeDefined();
    expect(await store.read(hash!)).toBe('linked content');
  });

  it('stores identical content once, so an unchanged file costs nothing twice', async () => {
    const first = await store.put('same content');
    const second = await store.put('same content');
    expect(first).toBe(second);
    expect(fs.readdirSync(path.join(directory, 'blobs'))).toHaveLength(1);
  });

  it('uses the same hash as the Node adapter, so a timeline survives a change of host', async () => {
    expect(await store.put('hello')).toBe('2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824');
  });

  it('answers nothing for a file that is not there, or for a directory', async () => {
    expect(await store.capture(path.join(directory, 'absent.ts'))).toBeUndefined();
    expect(await store.capture(directory)).toBeUndefined();
  });

  it('refuses a binary file rather than storing bytes no diff can use', async () => {
    const filePath = path.join(directory, 'image.bin');
    fs.writeFileSync(filePath, Buffer.from([0x89, 0x50, 0x00, 0x4e, 0x47]));
    expect(await store.capture(filePath)).toBeUndefined();
  });

  it('refuses a file past the size cap without reading it', async () => {
    const filePath = path.join(directory, 'huge.txt');
    fs.writeFileSync(filePath, 'x'.repeat(MAX_SNAPSHOT_BYTES + 1));
    const open = vi.spyOn(files, 'openBinaryReader');
    expect(await store.capture(filePath)).toBeUndefined();
    expect(open).not.toHaveBeenCalled();
  });

  it('captures a file exactly at the size cap', async () => {
    const filePath = path.join(directory, 'limit.txt');
    const content = 'x'.repeat(MAX_SNAPSHOT_BYTES);
    fs.writeFileSync(filePath, content);
    const hash = await store.capture(filePath);
    expect(await store.read(hash!)).toBe(content);
  });

  it('still rejects a file that grows after it was measured', async () => {
    const filePath = path.join(directory, 'growing.txt');
    fs.writeFileSync(filePath, 'x'.repeat(MAX_SNAPSHOT_BYTES + 1));
    const measured = await files.fileInfo(filePath, { aborted: false } as never);
    expect(measured.ok).toBe(true);
    vi.spyOn(files, 'fileInfo').mockResolvedValueOnce({
      ok: true,
      value: { ...(measured as { value: object }).value, size: 5 } as never,
    });
    expect(await store.capture(filePath)).toBeUndefined();
  });

  it('answers nothing for a hash it never held, and for one that is not a hash', async () => {
    expect(await store.read('0'.repeat(64))).toBeUndefined();
    expect(await store.read('../../etc/passwd')).toBeUndefined();
  });

  it('removes everything it stored when the session ends', async () => {
    await store.put('content');
    await store.clear();
    expect(fs.existsSync(path.join(directory, 'blobs'))).toBe(false);
    await expect(store.clear()).resolves.toBeUndefined();
  });

  it('refuses to work before it has been told where to store', async () => {
    const uninitialized = new FileSystemSnapshotStore(nativePath, files);
    await expect(uninitialized.put('content')).rejects.toThrow('not initialized');
  });
});
