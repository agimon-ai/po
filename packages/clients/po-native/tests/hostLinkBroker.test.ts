import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { SealedHttpRequest } from '../src/adapters/remoteHttp';
import type { TrustedSession } from '../src/services/deviceTrust';

vi.mock('../src/services/deviceTrust', () => ({ currentSession: vi.fn(), stepUp: vi.fn() }));
import { createHostLinkBroker } from '../src/services/hostLinkBroker';

const first = 'phone-local-a';
const second = 'phone-local-b';
const invite = {
  inviteId: 'invitation',
  hostId: 'remote-a',
  url: 'https://a.example',
  ecdhPublicKey: 'A'.repeat(87),
  expiresAt: Date.now() + 60_000,
};
let linked: boolean;
let calls: { local: string; request: SealedHttpRequest }[];
let handle: (local: string, request: SealedHttpRequest) => Response;
let sessions: Map<string, TrustedSession>;
const stepUp = vi.fn(async (_action: string, _signal?: AbortSignal, local?: string) => `assertion-${local}`);
const list = (local: string) => ({
  hostId: local === first ? 'remote-a' : 'remote-b',
  peers: linked
    ? [
        {
          hostId: local === first ? 'remote-b' : 'remote-a',
          url: local === first ? 'https://b.example' : 'https://a.example',
          urlGeneration: 1,
        },
      ]
    : [],
});
const broker = () => createHostLinkBroker({ session: (id) => sessions.get(id), stepUp });

beforeEach(() => {
  linked = false;
  calls = [];
  stepUp.mockClear();
  stepUp.mockImplementation(async (_action, _signal, local) => `assertion-${local}`);
  handle = (local, request) => {
    if (request.target.endsWith('/links')) return Response.json(list(local));
    if (request.target.endsWith('/prepare')) return Response.json({ ...invite, secret: 'must-not-relay' });
    if (request.target.endsWith('/accept')) {
      linked = true;
      return Response.json({ linked: true });
    }
    if (request.target.endsWith('/unlink')) return Response.json({ unlinked: true });
    return Response.json({ rebound: true });
  };
  sessions = new Map(
    [first, second].map((local) => [
      local,
      {
        hostId: local,
        origin: local === first ? 'https://a.example' : 'https://b.example',
        sealed: vi.fn(async (request: SealedHttpRequest) => {
          calls.push({ local, request });
          return handle(local, request);
        }),
      } as unknown as TrustedSession,
    ]),
  );
});

describe('native public-only host link broker', () => {
  it('confirms each selected local pairing separately and forwards only the public invite', async () => {
    await broker().link(first, second);
    expect(stepUp.mock.calls.map(([action, , local]) => [action, local])).toEqual([
      ['peer.link', first],
      ['peer.link', second],
    ]);
    const privileged = calls.filter(({ request }) => request.method === 'POST');
    expect(privileged.map(({ local, request }) => [local, request.headers])).toEqual([
      [
        first,
        [
          ['content-type', 'application/json'],
          ['x-po-assertion', `assertion-${first}`],
        ],
      ],
      [
        second,
        [
          ['content-type', 'application/json'],
          ['x-po-assertion', `assertion-${second}`],
        ],
      ],
    ]);
    expect(privileged.map(({ request }) => request.target)).toEqual([
      '/api/plugins/session-peer/link/prepare',
      '/api/plugins/session-peer/link/accept',
    ]);
    expect(JSON.parse(String(privileged[1]!.request.body))).toEqual({ invite });
    expect(JSON.stringify(calls)).not.toContain('must-not-relay');
    expect(calls.filter(({ request }) => request.target.endsWith('/links'))).toHaveLength(4);
  });
  it('refuses the same local host before sending anything', async () => {
    await expect(broker().link(first, first)).rejects.toThrow('different');
    expect(calls).toHaveLength(0);
  });
  it('refuses two local pairings resolving to the same remote identity', async () => {
    handle = () => Response.json({ hostId: 'same-remote', peers: [] });
    await expect(broker().link(first, second)).rejects.toThrow('itself');
    expect(stepUp).not.toHaveBeenCalled();
  });
  it('does not accept after denied first biometric confirmation', async () => {
    stepUp.mockRejectedValueOnce(new Error('Denied'));
    await expect(broker().link(first, second)).rejects.toThrow('Denied');
    expect(calls.every(({ request }) => request.method === 'GET')).toBe(true);
  });
  it('does not accept after denied second biometric confirmation', async () => {
    stepUp.mockResolvedValueOnce('first-assertion').mockRejectedValueOnce(new Error('Denied second'));
    await expect(broker().link(first, second)).rejects.toThrow('Denied second');
    expect(calls.some(({ request }) => request.target.endsWith('/accept'))).toBe(false);
  });
  it.each(['expired', 'malformed'])('refuses %s invitation before second step-up', async (kind) => {
    const original = handle;
    handle = (local, request) =>
      request.target.endsWith('/prepare')
        ? Response.json({ ...invite, ...(kind === 'expired' ? { expiresAt: 0 } : { ecdhPublicKey: 'invalid' }) })
        : original(local, request);
    await expect(broker().link(first, second)).rejects.toThrow('invalid or expired');
    expect(stepUp).toHaveBeenCalledTimes(1);
  });
  it('does not claim success on reused/refused accept', async () => {
    const original = handle;
    handle = (local, request) =>
      request.target.endsWith('/accept')
        ? Response.json({ error: 'reused' }, { status: 400 })
        : original(local, request);
    await expect(broker().link(first, second)).rejects.toThrow('request failed');
  });
  it('requires reciprocal confirmation even after accept reports success', async () => {
    const original = handle;
    handle = (local, request) =>
      request.target.endsWith('/accept') ? Response.json({ linked: true }) : original(local, request);
    await expect(broker().link(first, second)).rejects.toThrow('Both hosts');
  });
  it('cancels after first ceremony without sending its assertion', async () => {
    const controller = new AbortController();
    stepUp.mockImplementationOnce(async () => {
      controller.abort();
      return 'unused';
    });
    await expect(broker().link(first, second, controller.signal)).rejects.toThrow();
    expect(calls.every(({ request }) => request.method === 'GET')).toBe(true);
  });
  it('refuses a replaced connection after biometric confirmation', async () => {
    stepUp.mockImplementationOnce(async () => {
      sessions.delete(first);
      return 'unused';
    });
    await expect(broker().link(first, second)).rejects.toThrow('Reconnect');
    expect(calls.every(({ request }) => request.method === 'GET')).toBe(true);
  });
  it('unlinks by remote peer identity, never forgets a local pairing', async () => {
    await broker().unlink(first, 'remote-b');
    expect(calls).toHaveLength(1);
    expect(JSON.parse(String(calls[0]!.request.body))).toEqual({ hostId: 'remote-b' });
    expect(sessions.size).toBe(2);
    expect(stepUp).toHaveBeenCalledWith('peer.link', undefined, first);
  });
  it('does not repair a link not confirmed by both hosts', async () => {
    expect(await broker().repair(first, second)).toBe(false);
    expect(calls.every(({ request }) => request.method === 'GET')).toBe(true);
  });
  it('sends reciprocal hints through the paired sealed sessions, not peer URLs', async () => {
    linked = true;
    expect(await broker().repair(first, second)).toBe(true);
    expect(
      calls
        .filter(({ request }) => request.method === 'POST')
        .map(({ local, request }) => [local, JSON.parse(String(request.body))]),
    ).toEqual([
      [first, { hostId: 'remote-b', url: 'https://b.example' }],
      [second, { hostId: 'remote-a', url: 'https://a.example' }],
    ]);
    expect(stepUp).not.toHaveBeenCalled();
  });
  it('does not report repair when either sealed peer check refuses', async () => {
    linked = true;
    const original = handle;
    handle = (local, request) =>
      request.target.endsWith('/hint') && local === second
        ? Response.json({ rebound: false })
        : original(local, request);
    expect(await broker().repair(first, second)).toBe(false);
  });
  it('fails closed on malformed links and missing sessions', async () => {
    handle = () =>
      Response.json({ hostId: 'remote-a', peers: [{ hostId: 'remote-b', url: 'http://unsafe', urlGeneration: 0 }] });
    await expect(broker().links(first)).rejects.toThrow('origin');
    await expect(broker().links('unknown-local')).rejects.toThrow('Reconnect');
  });
});

it('prepares A without starting B, then consumes the public invitation exactly once', async () => {
  const client = broker();
  const prepared = await client.prepare(first, second);
  expect(stepUp.mock.calls.map(([, , id]) => id)).toEqual([first]);
  expect(calls.some(({ request }) => request.target.endsWith('/accept'))).toBe(false);
  await client.accept(prepared);
  await expect(client.accept(prepared)).rejects.toThrow('new link');
  expect(calls.filter(({ request }) => request.target.endsWith('/accept'))).toHaveLength(1);
});
it('discards an invitation without accepting and does not retain arbitrary public fields', async () => {
  const client = broker();
  const prepared = await client.prepare(first, second);
  expect(Object.isFrozen(prepared)).toBe(true);
  expect(Object.keys(prepared).sort()).toEqual(Object.keys(invite).sort());
  client.discard(prepared);
  await expect(client.accept(prepared)).rejects.toThrow('new link');
  expect(stepUp).toHaveBeenCalledTimes(1);
});
it('refuses invitation expiry while the second biometric prompt was open', async () => {
  const client = broker();
  const prepared = await client.prepare(first, second);
  const now = vi.spyOn(Date, 'now');
  stepUp.mockImplementationOnce(async () => {
    now.mockReturnValue(prepared.expiresAt + 1);
    return 'unused';
  });
  try {
    await expect(client.accept(prepared)).rejects.toThrow('expired');
    expect(calls.some(({ request }) => request.target.endsWith('/accept'))).toBe(false);
  } finally {
    now.mockRestore();
  }
});
it('refuses A being replaced during B biometric confirmation', async () => {
  const client = broker();
  const prepared = await client.prepare(first, second);
  stepUp.mockImplementationOnce(async () => {
    sessions.delete(first);
    return 'unused';
  });
  await expect(client.accept(prepared)).rejects.toThrow('Reconnect');
  expect(calls.some(({ request }) => request.target.endsWith('/accept'))).toBe(false);
});

it('identifies an older selected host without the links API without issuing any privileged request', async () => {
  const original = handle;
  handle = (local, request) =>
    local === second ? new Response('Not found', { status: 404 }) : original(local, request);
  await expect(broker().prepare(first, second)).rejects.toMatchObject({
    phoneUUID: second,
    message: expect.stringContaining('Update Po'),
  });
  expect(stepUp).not.toHaveBeenCalled();
});
