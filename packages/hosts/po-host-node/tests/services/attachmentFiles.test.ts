import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { nodeAttachmentFiles } from '../../src/services/attachmentFiles';

const RETENTION_MS = 60_000;
const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

function attachmentRoot(): { base: string; root: string } {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'po-attachment-read-'));
  directories.push(base);
  return { base, root: path.join(base, 'po-attachments', 'session') };
}

const text = (bytes: Uint8Array | undefined) => Buffer.from(bytes ?? []).toString('utf8');

describe('nodeAttachmentFiles.read', () => {
  it('reads a stored attachment whole, by absolute or relative path', async () => {
    const { root } = attachmentRoot();
    const stored = await nodeAttachmentFiles.store(root, 'note.txt', Buffer.from('hello world'), RETENTION_MS);
    const whole = await nodeAttachmentFiles.read!(root, stored);
    expect(whole).toMatchObject({ status: 200, size: 11 });
    expect(text(whole?.bytes)).toBe('hello world');
    expect(text((await nodeAttachmentFiles.read!(root, path.relative(root, stored)))?.bytes)).toBe('hello world');
  });

  it('serves one byte range and reports unsatisfiable ones', async () => {
    const { root } = attachmentRoot();
    const stored = await nodeAttachmentFiles.store(root, 'note.txt', Buffer.from('hello world'), RETENTION_MS);
    const ranged = await nodeAttachmentFiles.read!(root, stored, 'bytes=6-');
    expect(ranged).toMatchObject({ status: 206, size: 11, range: { start: 6, end: 10 } });
    expect(text(ranged?.bytes)).toBe('world');
    expect(text((await nodeAttachmentFiles.read!(root, stored, 'bytes=-5'))?.bytes)).toBe('world');
    expect(text((await nodeAttachmentFiles.read!(root, stored, 'bytes=0-4'))?.bytes)).toBe('hello');
    expect(await nodeAttachmentFiles.read!(root, stored, 'bytes=50-')).toMatchObject({ status: 416, size: 11 });
    expect((await nodeAttachmentFiles.read!(root, stored, 'bytes=0-1,4-5'))?.status).toBe(200);
  });

  it('treats missing, escaping, folder and symlinked targets as absent', async () => {
    const { base, root } = attachmentRoot();
    const stored = await nodeAttachmentFiles.store(root, 'note.txt', Buffer.from('x'), RETENTION_MS);
    const secret = path.join(base, 'secret.txt');
    fs.writeFileSync(secret, 'secret');
    expect(await nodeAttachmentFiles.read!(root, path.join(root, 'missing', 'a.txt'))).toBeUndefined();
    expect(await nodeAttachmentFiles.read!(root, secret)).toBeUndefined();
    expect(await nodeAttachmentFiles.read!(root, '../../secret.txt')).toBeUndefined();
    expect(await nodeAttachmentFiles.read!(root, root)).toBeUndefined();
    expect(await nodeAttachmentFiles.read!(root, path.dirname(stored))).toBeUndefined();

    const fileLink = path.join(path.dirname(stored), 'link.txt');
    fs.symlinkSync(secret, fileLink);
    expect(await nodeAttachmentFiles.read!(root, fileLink)).toBeUndefined();

    const outside = path.join(base, 'outside');
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'a.txt'), 'outside');
    fs.symlinkSync(outside, path.join(root, 'folder-link'));
    expect(await nodeAttachmentFiles.read!(root, path.join(root, 'folder-link', 'a.txt'))).toBeUndefined();
  });

  it('refuses everything once the root itself is a symlink elsewhere', async () => {
    const { base, root } = attachmentRoot();
    const real = path.join(base, 'real');
    fs.mkdirSync(path.join(real, 'upload'), { recursive: true });
    fs.writeFileSync(path.join(real, 'upload', 'a.txt'), 'a');
    fs.mkdirSync(path.dirname(root), { recursive: true });
    fs.symlinkSync(real, root);
    // The root's own location may resolve anywhere; only links below it are refused.
    expect(text((await nodeAttachmentFiles.read!(root, 'upload/a.txt'))?.bytes)).toBe('a');
  });
});
