import { expect, it, vi } from 'vitest';

import { createRequestHandler } from '../../src/builders/server/headlessRequestHandler';

const resource = { tool: 'po-logsink', resourceKey: 'global' };
const prefix = '/api/registry/v1/';
const loopback = '127.0.0.1';

function fixture() {
  const dispatch = vi.fn(async (): Promise<unknown> => ({ lease: null }));
  const publicRouteFor = vi.fn();
  const state = {
    options: { hostControlToken: 'secret', host: loopback, token: 'attach', hostRegistries: { dispatch } },
    accountRelayOf: vi.fn((): unknown => undefined),
    publicRouteFor,
  };
  async function call({
    headers = {},
    socket = {},
    method = 'POST',
    op = 'lease/lookup',
    body = JSON.stringify(resource),
  }: {
    headers?: Record<string, string | undefined>;
    socket?: object;
    method?: string;
    op?: string;
    body?: string;
  } = {}) {
    const response = { writeHead: vi.fn(), end: vi.fn() };
    const request = {
      method,
      url: prefix + op,
      headers: {
        host: '127.0.0.1:7000',
        'content-type': 'application/json',
        'x-po-host-control': 'secret',
        'x-po-csrf': '1',
        ...headers,
      },
      socket: { remoteAddress: loopback, localAddress: loopback, ...socket },
      async *[Symbol.asyncIterator]() {
        yield body;
      },
    };
    await createRequestHandler(state as never)(request as never, response as never);
    expect(publicRouteFor).not.toHaveBeenCalled();
    return { status: response.writeHead.mock.calls[0]![0], value: JSON.parse(response.end.mock.calls[0]![0]) };
  }
  return { call, dispatch, state };
}

it('requires a direct local host control request even on a public or attach-enabled server', async () => {
  const { call, dispatch, state } = fixture();
  for (const headers of [
    { 'x-po-host-control': undefined },
    { 'x-po-host-control': undefined, 'x-po-token': 'attach' },
    { 'x-po-host-control': 'wrong' },
    { 'x-po-csrf': undefined },
    { 'x-po-csrf': '0' },
    { host: 'remote.example' },
    { origin: 'https://example.org' },
    { authorization: 'Bearer attach' },
    { forwarded: 'for=remote' },
    { 'x-forwarded-proto': 'https' },
    { 'x-po-api-caller-account-relay': 'relay' },
  ])
    expect((await call({ headers })).status).toBe(403);
  for (const socket of [{ remoteAddress: '192.0.2.1' }, { localAddress: '192.0.2.1' }])
    expect((await call({ socket })).status).toBe(403);
  state.accountRelayOf.mockReturnValueOnce({});
  expect((await call()).status).toBe(403);
  state.options.host = '0.0.0.0';
  expect((await call()).status).toBe(403);
  state.options.host = loopback;
  Reflect.deleteProperty(state.options, 'hostRegistries');
  expect((await call()).status).toBe(403);
  expect(dispatch).not.toHaveBeenCalled();
});

it('accepts only exact contract operations and bounded, strict payloads', async () => {
  const { call, dispatch } = fixture();
  for (const op of ['constructor', 'sql', 'process/kill', 'lease/lookup?token=attach', 'a/../lease/lookup'])
    expect((await call({ op })).status).toBe(404);
  expect((await call({ method: 'GET' })).status).toBe(405);
  expect((await call({ headers: { 'content-type': 'text/plain' } })).status).toBe(415);
  expect((await call({ body: ' '.repeat(16385) })).status).toBe(413);
  for (const body of [
    '{',
    '',
    JSON.stringify({ ...resource, authorityScope: 'other' }),
    JSON.stringify({ ...resource, ownerId: 'other' }),
  ])
    expect((await call({ body })).status).toBe(400);
  const release = { ...resource, idempotencyKey: 'key', leaseId: 'lease', generation: 1 };
  expect((await call({ op: 'port/release', body: JSON.stringify(release) })).status).toBe(400);
  expect(dispatch).not.toHaveBeenCalled();
  const claimed = { ...release, claimToken: 'a'.repeat(32) };
  dispatch.mockResolvedValueOnce({ released: true });
  expect((await call({ op: 'port/release', body: JSON.stringify(claimed) })).status).toBe(200);
  expect(dispatch).toHaveBeenCalledWith('port/release', claimed);
  expect(await call()).toEqual({ status: 200, value: { lease: null } });
  expect(dispatch).toHaveBeenCalledWith('lease/lookup', resource);
});

it('preserves conflict codes without leaking internal data or unexpected responses', async () => {
  const { call, dispatch } = fixture();
  dispatch.mockRejectedValueOnce(Object.assign(new Error('secret'), { code: 'PO_REGISTRY_STALE_LEASE' }));
  const conflict = await call();
  expect(conflict).toMatchObject({ status: 409, value: { code: 'PO_REGISTRY_STALE_LEASE' } });
  expect(JSON.stringify(conflict)).not.toContain('secret');
  dispatch.mockRejectedValueOnce(new Error('secret')).mockResolvedValueOnce({ lease: null, token: 'secret' });
  for (const result of [await call(), await call()]) {
    expect(result.status).toBe(503);
    expect(JSON.stringify(result)).not.toContain('secret');
  }
});
