import { accountRelayPartition, invalidateAccountRelays, isHostId } from '@agimon-ai/po-web-dashboard';
import { browserTransportForHost } from '@agimon-ai/po-web-security/browser';
import { afterEach, expect, it, vi } from 'vitest';

import { createAccountRelays } from '../../src/web/lib/accountRelay';
import * as client from '../../src/web/lib/clientIdentity';

const account = { signedIn: true, issuer: 'https://cloud.test', subject: 'tú', org: 'team' };
const bootstrap = {
  version: 1,
  kind: 'hosted',
  issuer: account.issuer,
  session: { userId: account.subject, org: account.org },
};
const computer = {
  hostId: 'relay-' + 'a'.repeat(43),
  protocolVersion: 1,
  generation: 3,
  grantEpoch: '7',
  state: 'online',
  online: true,
};
afterEach(() => {
  invalidateAccountRelays();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('binds only a live account computer, pins requests and disconnects sockets and HTTP on invalidation', async () => {
  vi.stubGlobal('location', new URL(account.issuer));
  vi.spyOn(client, 'currentClientMetadata').mockReturnValue({
    version: 1,
    deviceId: 'cloud-device',
    instanceId: 'cloud-app',
    clientKind: 'web',
    deviceName: 'Browser',
    nameUpdatedAt: 1,
  });
  class Socket extends EventTarget {
    close = vi.fn();
    constructor(readonly url: string) {
      super();
    }
  }
  vi.stubGlobal('WebSocket', Socket);
  const request = vi.fn(async (path: RequestInfo | URL, _init?: RequestInit) =>
    Response.json(typeof path === 'string' && path.endsWith('bootstrap') ? bootstrap : { computers: [computer] }),
  );
  const relays = createAccountRelays(request, false);
  await relays.refresh(account);
  expect(request.mock.calls.map(([path]) => path)).toEqual(['/api/auth/bootstrap', '/api/owner/relay-computers']);
  const [[id, open]] = relays.connections;
  expect(isHostId(id)).toBe(true);
  expect(accountRelayPartition(id)).toContain('tú');
  expect(accountRelayPartition('00000000-0000-4000-8000-000000000001')).toBeUndefined();
  const socket = open('/api/ws');
  const url = new URL(socket.url);
  expect(url.origin).toBe('wss://cloud.test');
  expect(url.pathname).toBe('/hosts/' + computer.hostId + '/api/ws');
  expect([...url.searchParams.keys()]).toEqual(['poRelay', 'poClient']);
  expect(url.searchParams.get('poRelay')).toBe(
    Buffer.from(JSON.stringify([1, 'team', 'tú', 3, '7'])).toString('base64url'),
  );
  expect(() => open('/api/ws?secret=1')).toThrow();
  const transport = browserTransportForHost(id);
  await expect(transport.fetch('/api/../../other')).rejects.toThrow();
  await transport.fetch('/api/workspaces', { headers: { 'x-po-relay-version': '0' } });
  const [path, init] = request.mock.calls.at(-1)!;
  expect(path).toBe(account.issuer + '/hosts/' + computer.hostId + '/api/workspaces');
  expect(Object.fromEntries(new Headers(init?.headers))).toMatchObject({
    'x-po-relay-version': '1',
    'x-po-org': 'team',
    'x-po-relay-subject': encodeURIComponent(account.subject),
    'x-po-relay-epoch': '7',
    'x-po-relay-generation': '3',
  });
  const transient = open('/api/ws');
  transient.dispatchEvent(Object.assign(new Event('close'), { code: 1011 }));
  expect(() => open('/api/ws')).toThrow('Checking relay access.');
  await vi.waitFor(() => expect(open('/api/ws').url).toBe(socket.url));
  expect(accountRelayPartition(id)).toContain(account.subject);
  invalidateAccountRelays();
  expect(init?.signal?.aborted).toBe(true);
  expect(socket.close).toHaveBeenCalledOnce();
  expect(accountRelayPartition(id)).toBeNull();
  expect(() => open('/api/ws')).toThrow();
  await expect(transport.fetch('/api/workspaces')).rejects.toThrow();
});

it('rejects changed bootstrap identity, obsolete hosts and a late discovery after account loss', async () => {
  const request = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json(bootstrap));
  const relays = createAccountRelays(request, true);
  await relays.refresh({ ...account, subject: 'other' });
  expect(request).toHaveBeenCalledTimes(1);
  expect(request.mock.calls[0][0]).toBe('/hosts/cloud/api/auth/bootstrap');
  request
    .mockResolvedValueOnce(Response.json(bootstrap))
    .mockResolvedValueOnce(Response.json({ computers: [{ ...computer, protocolVersion: 0 }] }));
  await relays.refresh(account);
  expect(relays.connections.size).toBe(0);
  request.mockResolvedValueOnce(Response.json(bootstrap)).mockImplementationOnce(async () => {
    invalidateAccountRelays();
    return Response.json({ computers: [computer] });
  });
  await relays.refresh(account);
  expect(request.mock.calls.at(-1)?.[1]?.signal?.aborted).toBe(true);
  expect(relays.connections.size).toBe(0);
});

it('rotates the UUID on a grant change and fences a delayed HTTP result from the old connection', async () => {
  vi.stubGlobal('location', new URL(account.issuer));
  const request = vi.fn<typeof fetch>();
  const relays = createAccountRelays(request, false);
  const discover = async (grantEpoch: string) => {
    request
      .mockResolvedValueOnce(Response.json(bootstrap))
      .mockResolvedValueOnce(Response.json({ computers: [{ ...computer, grantEpoch }] }));
    await relays.refresh(account);
    return [...relays.connections.keys()][0];
  };
  const first = await discover('7');
  let finish!: (value: Response) => void;
  request.mockImplementationOnce(
    () =>
      new Promise<Response>((resolve) => {
        finish = resolve;
      }),
  );
  const pending = browserTransportForHost(first).fetch('/api/workspaces');
  const next = await discover('8');
  expect(next).not.toBe(first);
  expect(accountRelayPartition(first)).toBeNull();
  finish(Response.json({ workspaces: [] }));
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  request.mockResolvedValueOnce(new Response(null, { status: 410 }));
  await browserTransportForHost(next).fetch('/api/workspaces');
  expect(accountRelayPartition(next)).toBeNull();
  expect(relays.connections.size).toBe(0);
  expect(await discover('7')).toBe(first);
  relays.stop();
});

it.each([403, 404, 409, 503])('rechecks admission before treating HTTP %i as host loss', async (status) => {
  vi.stubGlobal('location', new URL(account.issuer));
  const request = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json(bootstrap))
    .mockResolvedValueOnce(Response.json({ computers: [computer] }))
    .mockResolvedValueOnce(new Response(null, { status }))
    .mockResolvedValueOnce(Response.json({ computers: [computer] }))
    .mockResolvedValueOnce(new Response(null, { status }))
    .mockResolvedValueOnce(Response.json({ computers: [{ ...computer, grantEpoch: '8' }] }));
  const relays = createAccountRelays(request, false);
  await relays.refresh(account);
  const [id] = relays.connections.keys();
  const transport = browserTransportForHost(id);
  const path = '/api/workspaces/w/sessions/s/submit';
  expect((await transport.fetch(path, { method: 'POST' })).status).toBe(status);
  expect(relays.connections.has(id)).toBe(true);
  expect(request.mock.calls[3][0]).toBe('/api/owner/relay-computers');
  await transport.fetch(path, { method: 'POST' });
  expect(accountRelayPartition(id)).toBeNull();
  expect(relays.connections.size).toBe(0);
  relays.stop();
});
