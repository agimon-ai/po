import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { runHost } from '../../src/cli/commands/host';

const environment = vi.hoisted(() => ({ HOME: '' }));
vi.mock('../../src/bin/hostBootstrap', () => ({ cliHost: { runtime: { environment } } }));
const host = { writeStdout: vi.fn(), writeStderr: vi.fn() };
const request = vi.fn();
const session = { sessionId: 's', name: 'test', workspaceId: 'w', generation: 7 };

beforeEach(async () => {
  environment.HOME = await fs.mkdtemp(path.join(os.tmpdir(), 'po-cli-registry-'));
  vi.stubGlobal('fetch', request);
});
afterEach(async () => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  await fs.rm(environment.HOME, { recursive: true, force: true });
});
async function descriptor() {
  const dir = path.join(environment.HOME, '.po/agent/server');
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  await fs.writeFile(
    path.join(dir, 'host-control.json'),
    JSON.stringify({ port: 1234, hostControlToken: 'a'.repeat(64), bootId: 'boot' }),
    { mode: 0o600 },
  );
}

it('lists, inspects and closes only the supplied generation without refetching', async () => {
  await descriptor();
  const page = { sessions: [session], cursor: 'next' };
  for (const value of [page, { sessions: [] }, { session }, { closed: true }])
    request.mockResolvedValueOnce(Response.json(value));
  expect(await runHost(['sessions'], host)).toBe(0);
  expect(host.writeStdout).toHaveBeenCalledWith(JSON.stringify(page) + '\n');
  expect(await runHost(['sessions', 'next'], host)).toBe(0);
  expect(await runHost(['session', 's'], host)).toBe(0);
  expect(await runHost(['close', 's', '7'], host)).toBe(0);
  expect(request.mock.calls.map(([url, init]) => [new URL(url).pathname, JSON.parse(init.body)])).toEqual([
    ['/api/registry/v1/session/list', {}],
    ['/api/registry/v1/session/list', { cursor: 'next' }],
    ['/api/registry/v1/session/get', { sessionId: 's' }],
    ['/api/registry/v1/session/close', { sessionId: 's', generation: 7, idempotencyKey: expect.any(String) }],
  ]);
});
it('rejects invalid fences before transport and reports missing or changed sessions', async () => {
  await descriptor();
  for (const fence of ['', '0', '1e2', '9007199254740992']) expect(await runHost(['close', 's', fence], host)).toBe(1);
  expect(request).not.toHaveBeenCalled();
  request
    .mockResolvedValueOnce(Response.json({ session: null }))
    .mockResolvedValueOnce(Response.json({ closed: false }));
  expect(await runHost(['session', 's'], host)).toBe(1);
  expect(await runHost(['close', 's', '7'], host)).toBe(1);
  expect(request).toHaveBeenCalledTimes(2);
});
it('reports offline to stderr only without a fallback', async () => {
  expect(await runHost(['sessions'], host)).toBe(1);
  expect(host.writeStderr).toHaveBeenCalledWith(
    expect.stringMatching(/PO_SERVER_UNAVAILABLE: .*Start the local Po server/),
  );
  expect(host.writeStdout).not.toHaveBeenCalled();
  expect(request).not.toHaveBeenCalled();
});
