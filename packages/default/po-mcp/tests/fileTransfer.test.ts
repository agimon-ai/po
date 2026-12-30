import fs from 'node:fs/promises';
import os from 'node:os';

import type { PoHeadlessExecutionContext } from '@agimon-ai/po-core/headless';
import { nodeGuardedFiles } from '@agimon-ai/po-host-node';
import { Base64 } from 'effect/encoding';
import { Value } from 'typebox/value';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { SaveFileParameters } from '../src/schemas/fileTransfer';
import { createFileTransferTools, type FileTransferOwner } from '../src/services/fileTransfer';
import { decodeFileBase64, downloadPublicFile, isPublicAddress } from '../src/services/nodeHost/download';
import { writeCwdFile } from '../src/services/nodeHost/storage';
import { path } from './hostPath';

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});
describe('file transfer', () => {
  it('requires exactly one complete file form', () => {
    expect(Value.Check(SaveFileParameters, { file: { name: 'a', data_base64: '' } })).toBe(true);
    expect(Value.Check(SaveFileParameters, { file: { download_url: 'https://example.com/a', file_name: 'a' } })).toBe(
      true,
    );
    expect(
      Value.Check(SaveFileParameters, {
        file: { name: 'a', data_base64: '', download_url: 'https://example.com', file_name: 'a' },
      }),
    ).toBe(false);
  });
  it('validates base64 and decoded size before allocation', () => {
    expect(new TextDecoder().decode(decodeFileBase64('aGk='))).toBe('hi');
    expect(decodeFileBase64(Base64.encode(new Uint8Array(5 * 1024 * 1024))).length).toBe(5 * 1024 * 1024);
    for (const input of ['!', 'a', 'a===', 'a'.repeat(7 * 1024 * 1024)])
      expect(() => decodeFileBase64(input)).toThrow();
    expect(() => decodeFileBase64(Base64.encode(new Uint8Array(5 * 1024 * 1024 + 1)))).toThrow();
  });
  it('refuses local, reserved, credentialed and non-HTTPS URLs', async () => {
    for (const ip of [
      '127.0.0.1',
      '10.0.0.1',
      '169.254.169.254',
      '100.64.0.1',
      '::1',
      '::ffff:127.0.0.1',
      '2001:db8::1',
    ])
      expect(isPublicAddress(ip)).toBe(false);
    expect(isPublicAddress('8.8.8.8')).toBe(true);
    for (const url of ['http://example.com', 'https://user:pass@example.com', 'https://127.0.0.1'])
      await expect(downloadPublicFile({ pinnedFetch: vi.fn() }, url)).rejects.toThrow();
    const controller = new AbortController();
    controller.abort();
    await expect(
      downloadPublicFile({ pinnedFetch: vi.fn() }, 'https://example.com', controller.signal),
    ).rejects.toThrow();
  });
  it('writes private exclusive files only through existing safe parents', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'po-transfer-'));
    roots.push(root);
    const target = await writeCwdFile(path, root, 'a.txt', new TextEncoder().encode('hi'), nodeGuardedFiles);
    expect(await fs.readFile(target, 'utf8')).toBe('hi');
    expect((await fs.stat(target)).mode & 0o777).toBe(0o600);
    await expect(
      writeCwdFile(path, root, 'a.txt', new TextEncoder().encode('bad'), nodeGuardedFiles),
    ).rejects.toThrow();
    await fs.symlink(root, path.join(root, 'link'));
    for (const name of ['../escape', '/absolute', 'link/new', 'missing/new', './new'])
      await expect(writeCwdFile(path, root, name, new TextEncoder().encode('bad'), nodeGuardedFiles)).rejects.toThrow();
    expect(await fs.readFile(target, 'utf8')).toBe('hi');
  });
});

describe('session-bound share tool', () => {
  it.each([
    { index: 0, input: {}, message: 'Invalid share_file parameters.' },
    { index: 1, input: { file: { name: 'a' } }, message: 'Provide exactly one file form.' },
    { index: 0, input: { path: 'a' }, message: 'File sharing is unavailable.' },
    { index: 1, input: { file: { name: 'a', data_base64: '' } }, message: 'Session file storage is unavailable.' },
  ])('rejects invalid arguments or unavailable services: $message', async ({ index, input, message }) => {
    await expect(
      createFileTransferTools()[index].execute('call', input, undefined, undefined, {} as PoHeadlessExecutionContext),
    ).rejects.toThrow(message);
  });
  it('returns actual host fields without consent or revoking completed shares', async () => {
    const revoke = vi.fn();
    const shareFile = vi.fn(async () => ({
      url: 'https://example.com/file',
      fileName: 'a',
      mimeType: 'text/plain',
      size: 1,
      expiresAt: 123,
      maxDownloads: 3,
      revoke,
    }));
    const owner = { host: { context: { shareFile } } } as unknown as FileTransferOwner;
    const tool = createFileTransferTools(owner)[0];
    expect(tool._meta?.['po/fileTransfer']).toBe(true);
    const result = await tool.execute('call', { path: 'a' }, undefined, undefined, {} as PoHeadlessExecutionContext);
    expect(result.structuredContent).toEqual({
      url: 'https://example.com/file',
      fileName: 'a',
      mimeType: 'text/plain',
      size: 1,
      expiresAt: 123,
      maxDownloads: 3,
    });
    expect(shareFile).toHaveBeenCalledWith('a', 'share_file');
    expect(revoke).not.toHaveBeenCalled();
  });
  it('revokes a delayed mint cancelled through the bound owner', async () => {
    const controller = new AbortController();
    const revoke = vi.fn();
    const shareFile = vi.fn(async () => {
      controller.abort(new Error('cancelled'));
      return {
        url: 'https://example.com/file',
        fileName: 'a',
        mimeType: 'text/plain',
        size: 1,
        expiresAt: 123,
        maxDownloads: 3,
        revoke,
      };
    });
    const owner = { signal: controller.signal, host: { context: { shareFile } } } as unknown as FileTransferOwner;
    await expect(
      createFileTransferTools(owner)[0].execute(
        'call',
        { path: 'a' },
        undefined,
        undefined,
        {} as PoHeadlessExecutionContext,
      ),
    ).rejects.toThrow('cancelled');
    expect(revoke).toHaveBeenCalledOnce();
  });
});
