import fs from 'node:fs/promises';
import os from 'node:os';

import type { PoDnsAddress } from '@agimon-ai/po-contract';
import { nodeGuardedFiles } from '@agimon-ai/po-host-node';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { downloadPublicFile } from '../src/services/nodeHost/download';
import { writeCwdFile } from '../src/services/nodeHost/storage';
import { path } from './hostPath';

const LIMIT = 25 * 1024 * 1024;
const PUBLIC = { address: '8.8.8.8', family: 4 } as const;
const roots: string[] = [];
const resolveDns = vi.fn<(host: string, signal?: AbortSignal) => Promise<readonly PoDnsAddress[]>>();
const pinnedFetch = vi.fn<(url: string, pinned: PoDnsAddress, signal?: AbortSignal) => Promise<Response>>();
const network = { resolveDns, pinnedFetch };
const cancel = vi.fn();
type Reply = { status?: number; headers?: Record<string, string>; chunks?: Uint8Array[]; stalled?: boolean };
let replies: Reply[];

beforeEach(() => {
  replies = [];
  cancel.mockReset();
  resolveDns.mockReset().mockResolvedValue([PUBLIC]);
  pinnedFetch.mockReset().mockImplementation(async (url, _pin, signal) => {
    const reply = replies.shift();
    if (!reply) throw new Error('Unexpected request: ' + url);
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of reply.chunks ?? []) controller.enqueue(chunk);
        if (reply.stalled) signal?.addEventListener('abort', () => controller.error(signal.reason), { once: true });
        else controller.close();
      },
      cancel,
    });
    return new Response(body, reply);
  });
});
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

describe('downloader security boundaries with injected host networking', () => {
  it('pins the first validated answer and keeps the URL authority', async () => {
    resolveDns.mockResolvedValue([PUBLIC, { address: '1.1.1.1', family: 4 }]);
    replies.push({ chunks: [new TextEncoder().encode('ok')] });
    expect(new TextDecoder().decode(await downloadPublicFile(network, 'https://files.example/a'))).toBe('ok');
    expect(resolveDns).toHaveBeenCalledWith('files.example', expect.any(AbortSignal));
    expect(pinnedFetch).toHaveBeenCalledWith('https://files.example/a', PUBLIC, resolveDns.mock.calls[0][1]);
  });

  it('fails closed when host primitives are missing', async () => {
    await expect(downloadPublicFile({ resolveDns }, 'https://files.example')).rejects.toThrow('pinned');
    await expect(downloadPublicFile({ pinnedFetch }, 'https://files.example')).rejects.toThrow('DNS');
    expect(pinnedFetch).not.toHaveBeenCalled();
  });

  it.each([
    '127.1',
    '0x7f000001',
    '10.0.0.1',
    '172.31.255.255',
    '192.168.1.1',
    '169.254.169.254',
    '100.127.255.255',
    '[::1]',
    '[::ffff:8.8.8.8]',
    '[fe80::1]',
    '[fc00::1]',
    '[2::1]',
  ])('blocks literal %s without DNS', async (host) => {
    await expect(downloadPublicFile(network, 'https://' + host)).rejects.toThrow('public addresses');
    expect(resolveDns).not.toHaveBeenCalled();
    expect(pinnedFetch).not.toHaveBeenCalled();
  });

  it.each(['http://files.example', 'https://user@files.example', 'https://[::ffff:127.0.0.1]'])(
    'blocks unsafe redirect to %s',
    async (location) => {
      replies.push({ status: 307, headers: { location } });
      await expect(downloadPublicFile(network, 'https://files.example')).rejects.toThrow(
        /credentials|public addresses/,
      );
      expect(pinnedFetch).toHaveBeenCalledTimes(1);
    },
  );

  it.each([{ answers: [] }, { answers: [PUBLIC, { address: '10.0.0.1', family: 4 as const }] }])(
    'rejects empty or mixed-public DNS answers before HTTPS: %j',
    async ({ answers }) => {
      resolveDns.mockResolvedValue(answers);
      await expect(downloadPublicFile(network, 'https://files.example/a')).rejects.toThrow('public addresses');
      expect(pinnedFetch).not.toHaveBeenCalled();
    },
  );

  it('rejects credentials before DNS or HTTPS', async () => {
    await expect(downloadPublicFile(network, 'https://user:secret@files.example/a')).rejects.toThrow('credentials');
    expect(resolveDns).not.toHaveBeenCalled();
    expect(pinnedFetch).not.toHaveBeenCalled();
  });

  it('revalidates redirected DNS and refuses a public-to-private hop', async () => {
    resolveDns.mockResolvedValueOnce([PUBLIC]).mockResolvedValueOnce([{ address: '127.0.0.1', family: 4 }]);
    replies.push({ status: 302, headers: { location: 'https://private.example/a' }, stalled: true });
    await expect(downloadPublicFile(network, 'https://files.example/a')).rejects.toThrow('public addresses');
    expect(resolveDns).toHaveBeenNthCalledWith(2, 'private.example', expect.any(AbortSignal));
    expect(pinnedFetch).toHaveBeenCalledTimes(1);
    expect(cancel).toHaveBeenCalled();
  });

  it.each([3, 4])('allows at most three redirects (%i redirects)', async (count) => {
    for (let i = 0; i < count; i += 1) replies.push({ status: 302, headers: { location: `/hop${i}` } });
    replies.push({ chunks: [new TextEncoder().encode('done')] });
    const result = downloadPublicFile(network, 'https://files.example/a');
    if (count === 3) expect(new TextDecoder().decode(await result)).toBe('done');
    else await expect(result).rejects.toThrow('Too many redirects');
    expect(pinnedFetch).toHaveBeenCalledTimes(4);
    expect(resolveDns).toHaveBeenCalledTimes(4);
  });

  it('refuses advertised overflow without reading the body', async () => {
    replies.push({ headers: { 'content-length': String(LIMIT + 1) }, chunks: [new TextEncoder().encode('unused')] });
    await expect(downloadPublicFile(network, 'https://files.example/a')).rejects.toThrow('size limit');
    expect(cancel).toHaveBeenCalled();
  });

  it.each([LIMIT, LIMIT + 1])('enforces streamed cap even without content-length (%i bytes)', async (size) => {
    replies.push({ chunks: [new Uint8Array(LIMIT), new Uint8Array(size - LIMIT)], stalled: size > LIMIT });
    const result = downloadPublicFile(network, 'https://files.example/a');
    if (size === LIMIT) expect((await result).length).toBe(LIMIT);
    else {
      await expect(result).rejects.toThrow('25 MiB');
      expect(cancel).toHaveBeenCalled();
    }
  });

  it('propagates cancellation to a stalled HTTPS request', async () => {
    replies.push({ stalled: true });
    const controller = new AbortController();
    const result = downloadPublicFile(network, 'https://files.example/a', controller.signal);
    const assertion = expect(result).rejects.toThrow('cancelled');
    await vi.waitFor(() => expect(pinnedFetch).toHaveBeenCalledTimes(1));
    controller.abort(new Error('cancelled'));
    await assertion;
    expect(pinnedFetch.mock.calls[0][2]?.aborted).toBe(true);
  });

  it('rejects a truncated response instead of returning partial bytes', async () => {
    replies.push({ headers: { 'content-length': '10' }, chunks: [new TextEncoder().encode('partial')] });
    await expect(downloadPublicFile(network, 'https://files.example/a')).rejects.toThrow('interrupted');
  });

  it('cancels while DNS is pending without starting HTTPS', async () => {
    resolveDns.mockImplementation(() => new Promise(() => {}));
    const controller = new AbortController();
    const result = downloadPublicFile(network, 'https://files.example/a', controller.signal);
    const assertion = expect(result).rejects.toThrow('DNS cancelled');
    controller.abort(new Error('DNS cancelled'));
    await assertion;
    expect(pinnedFetch).not.toHaveBeenCalled();
  });

  it('uses a 30-second deadline and rejects a stalled request when it fires', async () => {
    const deadline = new AbortController();
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal);
    replies.push({ stalled: true });
    const result = downloadPublicFile(network, 'https://files.example/a');
    const assertion = expect(result).rejects.toThrow('deadline');
    await vi.waitFor(() => expect(pinnedFetch).toHaveBeenCalledTimes(1));
    expect(timeout).toHaveBeenCalledWith(30_000);
    deadline.abort(new Error('deadline'));
    await assertion;
  });
});

describe('storage security on real temporary files', () => {
  it('closes the exclusive handle when its initial stat fails', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'po-security-'));
    roots.push(root);
    const open = fs.open.bind(fs);
    const close = vi.fn();
    vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
      const handle = await open(...args);
      vi.spyOn(handle, 'stat').mockRejectedValue(new Error('stat failure'));
      const originalClose = handle.close.bind(handle);
      vi.spyOn(handle, 'close').mockImplementation(async () => {
        close();
        await originalClose();
      });
      return handle;
    });
    await expect(writeCwdFile(path, root, 'new', new TextEncoder().encode('data'), nodeGuardedFiles)).rejects.toThrow(
      'stat failure',
    );
    expect(close).toHaveBeenCalledTimes(1);
    expect((await fs.stat(path.join(root, 'new'))).size).toBe(0);
  });
  it('refuses a final symlink without overwriting its referent', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'po-security-'));
    roots.push(root);
    const original = path.join(root, 'original');
    await fs.writeFile(original, 'keep');
    await fs.symlink(original, path.join(root, 'link'));
    await expect(
      writeCwdFile(path, root, 'link', new TextEncoder().encode('replace'), nodeGuardedFiles),
    ).rejects.toThrow();
    expect(await fs.readFile(original, 'utf8')).toBe('keep');
    expect((await fs.lstat(path.join(root, 'link'))).isSymbolicLink()).toBe(true);
  });

  it('detects an ancestor swap after open but can leave an empty artifact outside cwd', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'po-security-'));
    roots.push(root);
    const cwd = path.join(root, 'cwd');
    const parent = path.join(cwd, 'parent');
    const outside = path.join(root, 'outside');
    await fs.mkdir(parent, { recursive: true });
    await fs.mkdir(outside);
    const open = fs.open.bind(fs);
    vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
      await fs.rename(parent, path.join(cwd, 'old-parent'));
      await fs.symlink(outside, parent);
      return open(...args);
    });
    await expect(
      writeCwdFile(path, cwd, 'parent/new', new TextEncoder().encode('data'), nodeGuardedFiles),
    ).rejects.toThrow('Parent directory changed');
    expect((await fs.stat(path.join(outside, 'new'))).size).toBe(0);
    expect((await fs.stat(path.join(outside, 'new'))).mode & 0o777).toBe(0o600);
  });

  it('truncates its exclusive file and closes the handle after a write failure', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'po-security-'));
    roots.push(root);
    const open = fs.open.bind(fs);
    const close = vi.fn();
    vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
      const handle = await open(...args);
      const write = handle.writeFile.bind(handle);
      vi.spyOn(handle, 'writeFile').mockImplementation(async () => {
        await write(new TextEncoder().encode('partial'));
        throw new Error('disk failure');
      });
      const originalClose = handle.close.bind(handle);
      vi.spyOn(handle, 'close').mockImplementation(async () => {
        close();
        await originalClose();
      });
      return handle;
    });
    await expect(writeCwdFile(path, root, 'new', new TextEncoder().encode('data'), nodeGuardedFiles)).rejects.toThrow(
      'disk failure',
    );
    expect(await fs.readdir(root)).toEqual(['new']);
    expect((await fs.stat(path.join(root, 'new'))).size).toBe(0);
    expect((await fs.stat(path.join(root, 'new'))).mode & 0o777).toBe(0o600);
    expect(close).toHaveBeenCalledTimes(1);
  });
  it('preserves an unrelated replacement at the failed write pathname', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'po-security-'));
    roots.push(root);
    const target = path.join(root, 'new');
    const open = fs.open.bind(fs);
    vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
      const handle = await open(...args);
      const write = handle.writeFile.bind(handle);
      vi.spyOn(handle, 'writeFile').mockImplementation(async () => {
        await write(new TextEncoder().encode('partial'));
        await fs.unlink(target);
        await fs.writeFile(target, 'unrelated replacement');
        throw new Error('disk failure');
      });
      return handle;
    });
    await expect(writeCwdFile(path, root, 'new', new TextEncoder().encode('data'), nodeGuardedFiles)).rejects.toThrow(
      'disk failure',
    );
    expect(await fs.readFile(target, 'utf8')).toBe('unrelated replacement');
  });
});
