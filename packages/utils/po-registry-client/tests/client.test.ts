import { chmod, link, mkdir, mkdtemp, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { expect, it, vi } from 'vitest';

import { createRegistryClient } from '../src/exports/index';
import { createNodeRegistryClient } from '../src/exports/node';
const token = 'b'.repeat(64);
const descriptor = { port: 4123, bootId: 'boot', hostControlToken: token };
const unavailable = { code: 'PO_SERVER_UNAVAILABLE' };
function fixture(environment: Record<string, string> = {}) {
  const readPrivateFile = vi.fn(async (_file: string) => JSON.stringify(descriptor));
  const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json({ sessions: [] }));
  const options = { environment, homeDirectory: '/test', path: path.posix, readPrivateFile, fetch };
  return { options, client: createRegistryClient(options), readPrivateFile, fetch };
}
it.each([
  [{}, '/test/.po/agent'],
  [{ PO_HOME: ' custom ' }, '/test/custom/agent'],
  [{ PI_CODING_AGENT_DIR: '~/a', PO_HOME: '/unused' }, '/test/a'],
  [{ PI_CODING_AGENT_DIR: '~' }, '/test'],
  [{ PI_CODING_AGENT_DIR: '/custom' }, '/custom'],
] as const)('uses admitted directory %j and only authenticated loopback POST', async (environment, dir) => {
  const { client, readPrivateFile, fetch } = fixture(environment);
  await expect(client.request('session/list', {})).resolves.toEqual({ sessions: [] });
  expect(readPrivateFile).toHaveBeenCalledWith(dir + '/server/host-control.json');
  expect(fetch).toHaveBeenCalledWith(
    'http://127.0.0.1:4123/api/registry/v1/session/list',
    expect.objectContaining({
      body: '{}',
      method: 'POST',
      redirect: 'error',
      credentials: 'omit',
      headers: { 'x-po-csrf': '1', 'content-type': 'application/json', 'x-po-host-control': token },
    }),
  );
});
it.each([{ bootId: '' }, { bootId: 1 }, { port: 0 }, { port: 65536 }, { port: '123' }, { hostControlToken: 'secret' }])(
  'rejects unsafe descriptor %j',
  async (fields) => {
    const { client, readPrivateFile, fetch } = fixture();
    readPrivateFile.mockResolvedValue(JSON.stringify({ ...descriptor, ...fields }));
    await expect(client.request('session/list', {})).rejects.toMatchObject(unavailable);
    expect(fetch).not.toHaveBeenCalled();
  },
);
it('refreshes once on stale control', async () => {
  const { client, readPrivateFile, fetch } = fixture();
  readPrivateFile.mockResolvedValueOnce(JSON.stringify({ ...descriptor, port: 1111 }));
  fetch.mockResolvedValueOnce(new Response(null, { status: 401 }));
  await client.request('session/list', {});
  expect(readPrivateFile).toHaveBeenCalledTimes(2);
  expect(fetch.mock.calls[1]?.[0]).toContain(':4123/');
});
it('rejects malformed replies and bounds retries', async () => {
  const { client, fetch } = fixture();
  fetch.mockImplementation(async () => Response.json({ sessions: 'bad' }));
  await expect(client.request('session/list', {})).rejects.toMatchObject(unavailable);
  expect(fetch).toHaveBeenCalledTimes(2);
});
it('does not replay a mutation or expose raw transport errors', async () => {
  const { client, fetch } = fixture();
  fetch.mockRejectedValue(new Error(token));
  const body = { sessionId: 'a', generation: 1, idempotencyKey: 'key' };
  await expect(client.request('session/close', { ...body, idempotencyKey: '' })).rejects.toThrow(
    'Invalid registry request',
  );
  const result = client.request('session/close', body);
  await expect(result).rejects.toMatchObject(unavailable);
  await expect(result).rejects.not.toThrow(token);
  expect(fetch).toHaveBeenCalledTimes(1);
});
it('preserves only validated error codes', async () => {
  const { client, fetch } = fixture();
  const code = 'PO_REGISTRY_CONFLICT';
  fetch.mockResolvedValue(Response.json({ code, message: token }, { status: 409 }));
  const result = client.request('session/list', {});
  await expect(result).rejects.toMatchObject({ code });
  await expect(result).rejects.not.toThrow(token);
  expect(fetch).toHaveBeenCalledTimes(1);
});
it('aborts stalled requests', async () => {
  const { options, fetch } = fixture();
  fetch.mockImplementation(() => new Promise(() => {}));
  await expect(createRegistryClient({ ...options, timeoutMs: 10 }).request('session/list', {})).rejects.toMatchObject(
    unavailable,
  );
  expect(fetch.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
});
it.skipIf(!process.getuid)(
  'opens only a private single-link regular descriptor in a safe server directory',
  async () => {
    const homeDirectory = await mkdtemp(path.join(tmpdir(), 'po-registry-'));
    try {
      const { fetch } = fixture();
      const client = createNodeRegistryClient({ environment: {}, homeDirectory, fetch });
      const dir = path.join(homeDirectory, '.po/agent/server');
      const file = path.join(dir, 'host-control.json');
      const denied = () => expect(client.request('session/list', {})).rejects.toMatchObject(unavailable);
      await denied();
      await mkdir(dir, { recursive: true, mode: 0o700 });
      await writeFile(file, JSON.stringify(descriptor), { mode: 0o600 });
      await chmod(file, 0o644);
      await denied();
      await chmod(file, 0o600);
      await chmod(dir, 0o777);
      await denied();
      await chmod(dir, 0o700);
      await link(file, file + '.link');
      await denied();
      await unlink(file + '.link');
      await rename(file, file + '.real');
      await symlink(file + '.real', file);
      await denied();
      expect(fetch).not.toHaveBeenCalled();
      await unlink(file);
      await rename(file + '.real', file);
      await expect(client.request('session/list', {})).resolves.toEqual({ sessions: [] });
    } finally {
      await rm(homeDirectory, { recursive: true, force: true });
    }
  },
);
