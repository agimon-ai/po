import { DatabaseSync, type SQLInputValue } from 'node:sqlite';

import { forwardRelayTraffic, type RelayApplicationRequest } from '@agimon-ai/po-mesh';
import { expect, it, vi } from 'vitest';

import { CloudNetworkStorage } from '../src/composition/network';
import { createCloudFederationTransport, createCloudRelay } from '../src/composition/networkRelay';

function storage() {
  const db = new DatabaseSync(':memory:');
  return new CloudNetworkStorage({
    sql: {
      exec(query: string, ...args: SQLInputValue[]) {
        const rows = db.prepare(query).all(...args);
        return { toArray: () => rows };
      },
    },
    transactionSync: (fn: () => unknown) => fn(),
  } as unknown as ConstructorParameters<typeof CloudNetworkStorage>[0]);
}
const networkId = 'org';
function request(destinationHostId: string, body: string): RelayApplicationRequest {
  return {
    url: 'https://untrusted.example/api/test?q=1',
    method: 'POST',
    body,
    headers: [
      ['x-po-federation-envelope', JSON.stringify({ payload: { networkId, destinationHostId } })],
      ['x-po-identity-token', 'secret-token'],
    ],
  };
}
function fixture() {
  const stores = { a: storage(), b: storage() };
  const hosts = Object.entries(stores).map(([hostId, store]) => ({
    hostId,
    publicKey: store.publicKey(),
    endpoints: [] as string[],
  }));
  for (const store of Object.values(stores)) store.write('roster', { networkId, epoch: 1, hosts, tombstones: [] });
  const frames: string[] = [];
  const endpoints = new Map<string, ReturnType<typeof createCloudRelay>>();
  let active = true;
  let drop = false;
  function bind(hostId: 'a' | 'b', peerId: string) {
    const dispatch = vi.fn(async (r: Request) => new Response(hostId + ':' + (await r.text()), { status: 201 }));
    const ports = { networkId, hostId, storage: stores[hostId], dispatch };
    const relay = createCloudRelay({
      ...ports,
      peerId,
      current: () => active,
      send(frame) {
        frames.push(JSON.stringify(frame));
        if (
          !forwardRelayTraffic(frame, networkId, hostId, (destination, wire) => {
            if (!drop) void endpoints.get(destination)!.receive(wire);
            return true;
          })
        )
          throw new Error('Invalid wire');
      },
    });
    endpoints.set(hostId, relay);
    const transport = createCloudFederationTransport({ ...ports, relay: () => relay });
    return {
      relay,
      dispatch,
      send: (id: string, body: string) =>
        transport.request({ networkId, hostId: id }, request(id, body), new AbortController().signal),
    };
  }
  return {
    a: bind('a', 'b'),
    b: bind('b', 'a'),
    wakeB: () => bind('b', 'a'),
    frames,
    stores,
    hosts,
    fence() {
      active = false;
    },
    drop() {
      drop = true;
    },
  };
}
it('correlates simultaneous sealed RPCs in both directions, without leaking bodies or credentials', async () => {
  const { a, b, frames } = fixture();
  const replies = await Promise.all([
    a.send('b', 'secret-first'),
    b.send('a', 'secret-second'),
    a.send('b', 'secret-third'),
  ]);
  expect(await Promise.all(replies.map((r) => r.text()))).toEqual([
    'b:secret-first',
    'a:secret-second',
    'b:secret-third',
  ]);
  expect(replies.every((r) => r.status === 201)).toBe(true);
  expect(frames.join('')).not.toContain('secret-');
  const replay = frames.map((f) => JSON.parse(f)).find((f) => f.sealed && f.destinationHostId === 'b');
  await b.relay.receive(replay);
  expect(b.dispatch).toHaveBeenCalledTimes(2);
});
it('fences stale channels and reports uncertain writes on disconnect', async () => {
  const { a, frames, drop, fence } = fixture();
  await a.send('b', 'hello');
  drop();
  const count = frames.length;
  const sent = a.send('b', 'lost');
  await vi.waitFor(() => expect(frames.length).toBe(count + 1));
  fence();
  await expect(a.send('b', 'blocked')).rejects.toThrow('Relay unavailable');
  a.relay.close();
  await expect(sent).rejects.toThrow('uncertain');
});
it('uses local dispatch or the enrolled HTTPS authority, not the caller URL or a fallback', async () => {
  const { a, stores, hosts, frames } = fixture();
  expect(await (await a.send('a', 'local')).text()).toBe('a:local');
  hosts[1]!.endpoints.push('https://enrolled.example');
  stores.a.write('roster', { networkId, epoch: 2, hosts, tombstones: [] });
  const direct = vi.fn(async (_request: Request): Promise<Response> => {
    throw new Error('offline');
  });
  vi.stubGlobal('fetch', direct);
  try {
    await expect(a.send('b', 'private')).rejects.toThrow('offline');
    expect(direct.mock.calls[0]![0].url).toBe('https://enrolled.example/api/test?q=1');
    expect(direct.mock.calls[0]![0].redirect).toBe('manual');
    direct.mockResolvedValueOnce(Response.redirect('https://untrusted.example', 307));
    await expect(a.send('b', 'private')).rejects.toThrow('Federation redirect refused');
    expect(direct).toHaveBeenCalledTimes(2);
    expect(frames).toEqual([]);
  } finally {
    vi.unstubAllGlobals();
  }
});

it('requires a fresh exchange after wake and rejects the previous authenticated offer', async () => {
  const { a, b, frames, wakeB } = fixture();
  await a.send('b', 'before');
  b.relay.close();
  const awake = wakeB();
  await expect(awake.relay.receive(JSON.parse(frames[0]!))).rejects.toThrow();
  const requestFrame = frames.map((f) => JSON.parse(f)).find((f) => f.sealed && f.destinationHostId === 'b');
  await expect(awake.relay.receive(requestFrame)).rejects.toThrow('Relay reconnect required');
  expect(awake.dispatch).not.toHaveBeenCalled();
});

it('cancels a waiter while the link offer is unanswered without sending the write', async () => {
  const { a, frames, drop } = fixture();
  drop();
  const controller = new AbortController();
  const pending = a.relay.request(request('b', 'private'), controller.signal);
  await vi.waitFor(() => expect(frames).toHaveLength(1));
  controller.abort();
  await expect(pending).rejects.toThrow('Relay unavailable');
  a.relay.close();
  expect(JSON.parse(frames[0]!).kind).toBe('link');
});
