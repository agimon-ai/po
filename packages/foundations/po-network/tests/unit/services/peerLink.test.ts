import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { PoApiHandler } from '@agimon-ai/po-core/packageApi';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { createSessionDeliveryService } from '@agimon-ai/po-session';
import { deriveEcdhSecret, deriveHkdfBits, encodeBase64Url, generateEcdhKeyPair } from '@agimon-ai/po-web-security';
import { Effect, Exit, FiberSet, Scope } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createPeerInboxRegistry } from '../../../src/services/peerInbox';
import { createPeerInboxApi, makePeerPollScheduler } from '../../../src/services/peerInboxApi';
import type { PeerLinkInvite } from '../../../src/services/peerLink';
import { createPeerCommunication, peerRequestHeaders } from '../../../src/services/peerTransport';
import { authenticatedPeerPost, openPeerEpoch, sendSealedPeerEnvelope } from '../../../src/services/sealedPeerChannel';
import { createSessionGroupBridge } from '../../../src/services/sessionGroupBridge';
import { createSessionGroupDeliveryAuthorizer } from '../../../src/services/sessionIntercom';
import { createSessionPeers } from '../../../src/services/sessionPeers';
import { openDelivery } from '../../deliveryDatabase';
import { openTestGroupStore } from '../../groupDatabase';
import { replayDatabase } from '../../replayDatabase';

const testPath = createNodePlatform().path;

const databases: Awaited<ReturnType<typeof replayDatabase>>[] = [];
const platform = createNodePlatform();
const homes: string[] = [];
const handlers: PoApiHandler[] = [];
const lifetimes: Scope.Closeable[] = [];
const bridges: ReturnType<typeof createSessionGroupBridge>[] = [];
const routers = new Map<string, PoApiHandler>();
const wire = vi.fn<typeof fetch>(async (input, init) => {
  const request = new Request(input, init);
  const url = new URL(request.url);
  const handler = routers.get(url.origin);
  if (!handler) throw new Error('Host is offline.');
  return handler.fetch(
    new Request(new URL(url.pathname.replace('/api/plugins/session-peer', ''), url.origin), request),
  );
});
/** `account` names the other computer on the same account roster. The proof header stands in for its signature. */
async function host(name: string, account?: string) {
  const homeDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'po-links-api-'));
  homes.push(homeDirectory);
  let origin = `https://${name}.trycloudflare.com`;
  const peers = await createSessionPeers({ path: testPath, fs: platform.env(homeDirectory), homeDirectory });
  await peers.identity();
  const bridge = createSessionGroupBridge({
    peers,
    hostCrypto: platform.hostCrypto,
    groups: await openTestGroupStore(path.join(homeDirectory, 'groups.sqlite')),
    onError: () => undefined,
    send: async (hostId, advert) => {
      const config = peers.current()!;
      const peer = config.peers.find((entry) => entry.hostId === hostId)!;
      await authenticatedPeerPost({
        config,
        peer,
        path: '/api/plugins/session-peer/control',
        value: { type: 'groups', groups: advert },
        hostCrypto: platform.hostCrypto,
        fetch: wire,
      });
    },
  });
  bridges.push(bridge);
  const lifetime = Scope.makeUnsafe();
  lifetimes.push(lifetime);
  const database = await replayDatabase(path.join(homeDirectory, 'central.sqlite'));
  databases.push(database);
  const inboxes = createPeerInboxRegistry();
  const handler = createPeerInboxApi({
    path: testPath,
    inboxes,
    invocation: { runExit: Effect.runPromiseExit },
    schedulePoll: Effect.runSync(makePeerPollScheduler.pipe(Scope.provide(lifetime))),
    fs: platform.env(homeDirectory),
    database,
    hostCrypto: platform.hostCrypto,
    peers,
    groups: () => bridge,
    origin: () => origin,
    ...(account
      ? {
          hosts: () => ({
            hosts: () => [{ hostId: account, https: true }],
            fetch: async (hostId: string, request: { method: string; path: string; body?: string }) =>
              wire(new URL(request.path, `https://${hostId}.trycloudflare.com`), {
                method: request.method,
                body: request.body,
                headers: { 'x-po-host-proof': name },
              }).catch(() => undefined),
            verify: async (request: Request) => {
              const hostId = request.headers.get('x-po-host-proof');
              return hostId === account && new URL(request.url).pathname === '/api/plugins/session-peer/control'
                ? { hostId }
                : undefined;
            },
          }),
        }
      : {}),
    fetch: wire,
  }).start({ scope: 'host', homeDirectory, onNotice: () => {} });
  handlers.push(handler);
  routers.set(origin, handler);
  return {
    inboxes,
    database,
    peers,
    bridge,
    homeDirectory,
    handler,
    get origin() {
      return origin;
    },
    rotate(next: string) {
      routers.delete(origin);
      origin = next;
      routers.set(origin, handler);
    },
  };
}
async function call(handler: PoApiHandler, action: string, value: unknown = {}, stepUp = 'verified') {
  return handler.fetch(
    new Request(`http://internal/link/${action}`, {
      method: 'POST',
      body: JSON.stringify(value),
      headers: {
        'x-po-api-caller-locality': 'remote',
        'x-po-api-caller-device-id': 'device',
        'x-po-api-caller-step-up': stepUp,
      },
    }),
  );
}
async function link(a: Awaited<ReturnType<typeof host>>, b: Awaited<ReturnType<typeof host>>) {
  const invite = (await (await call(a.handler, 'prepare')).json()) as PeerLinkInvite;
  const result = await call(b.handler, 'accept', { invite });
  expect(result.status, await result.clone().text()).toBe(200);
  return invite;
}
afterEach(async () => {
  for (const handler of handlers.splice(0)) await Promise.resolve(handler.close());
  for (const scope of lifetimes.splice(0)) await Effect.runPromise(Scope.close(scope, Exit.void));
  for (const bridge of bridges.splice(0)) await bridge.close();
  for (const database of databases.splice(0)) await database.close();
  for (const home of homes.splice(0)) fs.rmSync(home, { recursive: true, force: true });
  routers.clear();
  wire.mockClear();
  vi.useRealTimers();
});

describe('ECDH peer links', () => {
  it('requires step-up on each host and stores matching secrets without returning them to the broker', async () => {
    const a = await host('a');
    const b = await host('b');
    expect((await call(a.handler, 'prepare', {}, 'not-required')).status).toBe(403);
    const invite = (await (await call(a.handler, 'prepare')).json()) as PeerLinkInvite;
    expect(invite).not.toHaveProperty('secret');
    expect((await call(b.handler, 'accept', { invite }, 'not-required')).status).toBe(403);
    expect((await call(b.handler, 'accept', { invite })).status).toBe(200);
    const ap = a.peers.current()!.peers[0]!;
    const bp = b.peers.current()!.peers[0]!;
    expect(ap.secret).toBe(bp.secret);
    expect(ap.secret).toHaveLength(43);
    expect(ap.allowedSessionIds).toEqual([]);
    expect(ap.allowedVoiceSessionIds).toEqual([]);
    expect(ap.hostId).toBe(b.peers.current()!.hostId);
    expect(bp.hostId).toBe(invite.hostId);
    const links = await a.handler.fetch(
      new Request('http://internal/links', {
        headers: { 'x-po-api-caller-locality': 'local', 'x-po-api-caller-step-up': 'not-required' },
      }),
    );
    expect(await links.text()).not.toContain(ap.secret);
  });

  it('refuses expired and consumed invites and removes failed preparations', async () => {
    const a = await host('a');
    const b = await host('b');
    const c = await host('c');
    const invite = await link(a, b);
    expect((await call(c.handler, 'accept', { invite })).status).toBe(400);
    expect(c.peers.current()!.peers).toEqual([]);
    const expired = { ...invite, inviteId: crypto.randomUUID(), expiresAt: Date.now() - 1 };
    expect((await call(c.handler, 'accept', { invite: expired })).status).toBe(400);
    expect(c.peers.current()!.peers).toEqual([]);
  });

  it('unlinks both hosts and rejects old authenticated control after tombstoning', async () => {
    const a = await host('a');
    const b = await host('b');
    await link(a, b);
    const config = a.peers.current()!;
    const peer = config.peers[0]!;
    expect((await call(a.handler, 'unlink', { hostId: peer.hostId })).status).toBe(200);
    expect(a.peers.current()!.peers).toEqual([]);
    expect(b.peers.current()!.peers).toEqual([]);
    expect(a.peers.current()!.revoked).toHaveLength(1);
    const body = JSON.stringify({ type: 'rebind', hostId: config.hostId, url: a.origin, urlGeneration: 99 });
    const response = await b.handler.fetch(
      new Request(`${b.origin}/control`, {
        method: 'POST',
        body,
        headers: peerRequestHeaders(config.hostId, peer, 'POST', '/control', body, undefined, platform.hostCrypto),
      }),
    );
    expect(response.status).toBe(401);
  });

  it('matches node:crypto P-256 ECDH+HKDF wire format when reusing po-web-security primitives', async () => {
    const inviteId = 'invite-wire-compat-1';
    const hostA = 'host-a';
    const hostB = 'host-b';
    const info = JSON.stringify(['po/session-peer/link/v1', hostA, hostB]);

    // Peer A uses po-web-security WebCrypto primitives (same path as peerLink).
    const peerA = await generateEcdhKeyPair();
    expect(peerA.publicKey).toMatch(/^[A-Za-z0-9_-]{87}$/u);

    // Peer B uses independent node:crypto P-256 ECDH + HKDF-SHA-256.
    const peerB = crypto.createECDH('prime256v1');
    peerB.generateKeys();
    const peerBPublicKey = peerB.getPublicKey().toString('base64url');
    expect(peerBPublicKey).toMatch(/^[A-Za-z0-9_-]{87}$/u);

    const secretFromA = encodeBase64Url(
      await deriveHkdfBits(await deriveEcdhSecret(peerA.privateKey, peerBPublicKey), {
        salt: inviteId,
        info,
      }),
    );

    const sharedFromB = peerB.computeSecret(Buffer.from(peerA.publicKey, 'base64url'));
    const secretFromB = Buffer.from(
      crypto.hkdfSync('sha256', sharedFromB, Buffer.from(inviteId, 'utf8'), Buffer.from(info, 'utf8'), 32),
    ).toString('base64url');

    expect(secretFromA).toBe(secretFromB);
    expect(secretFromA).toHaveLength(43);
  });
});

describe('authenticated URL rebind', () => {
  it('repairs one rotated host with a signed announcement', async () => {
    const a = await host('a');
    const b = await host('b');
    await link(a, b);
    a.rotate('https://a-new.trycloudflare.com');
    const config = await a.peers.announce(a.origin);
    const peer = config.peers[0]!;
    const body = JSON.stringify({
      type: 'rebind',
      hostId: config.hostId,
      url: a.origin,
      urlGeneration: config.self!.urlGeneration,
    });
    const headers = peerRequestHeaders(config.hostId, peer, 'POST', '/control', body, undefined, platform.hostCrypto);
    const request = () => new Request(`${b.origin}/control`, { method: 'POST', headers, body });
    expect((await b.handler.fetch(request())).status).toBe(200);
    expect(b.peers.current()!.peers[0]!.url).toBe(`${a.origin}/`);
    expect((await b.handler.fetch(request())).status).toBe(409);
    const send = (value: unknown, secret = peer.secret) => {
      const text = JSON.stringify(value);
      return b.handler.fetch(
        new Request(`${b.origin}/control`, {
          method: 'POST',
          body: text,
          headers: peerRequestHeaders(
            config.hostId,
            { ...peer, secret },
            'POST',
            '/control',
            text,
            Date.now() + 1,
            platform.hostCrypto,
          ),
        }),
      );
    };
    expect(
      (await send({ type: 'rebind', hostId: config.hostId, url: 'https://stale.example', urlGeneration: 1 })).status,
    ).toBe(409);
    expect(
      (await send({ type: 'rebind', hostId: 'other-host', url: 'https://evil.example', urlGeneration: 99 })).status,
    ).toBe(400);
    expect(
      (
        await send(
          { type: 'rebind', hostId: config.hostId, url: 'https://evil.example', urlGeneration: 99 },
          'wrong-secret'.repeat(4),
        )
      ).status,
    ).toBe(401);
    expect((await b.handler.fetch(new Request(`${b.origin}/control`, { method: 'POST', body }))).status).toBe(401);
    expect(b.peers.current()!.peers[0]!.url).toBe(`${a.origin}/`);
  });

  it('repairs both rotations via paired-device hints and refuses a wrong URL without changing storage', async () => {
    const a = await host('a');
    const b = await host('b');
    await link(a, b);
    a.rotate('https://a-new.trycloudflare.com');
    b.rotate('https://b-new.trycloudflare.com');
    const aid = a.peers.current()!.hostId;
    const bid = b.peers.current()!.hostId;
    expect((await call(a.handler, 'hint', { hostId: bid, url: 'https://wrong.example' }, 'not-required')).status).toBe(
      400,
    );
    const ar = await call(a.handler, 'hint', { hostId: bid, url: b.origin }, 'not-required');
    expect(ar.status, await ar.clone().text()).toBe(200);
    expect((await call(b.handler, 'hint', { hostId: aid, url: a.origin }, 'not-required')).status).toBe(200);
    expect(a.peers.current()!.peers[0]!.url).toBe(`${b.origin}/`);
    expect(b.peers.current()!.peers[0]!.url).toBe(`${a.origin}/`);
  });
});

describe('same-owner automatic links', () => {
  it('links two account computers without step-up and does not remake a link the person removed', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const a = await host('auto-a', 'auto-b');
    const b = await host('auto-b', 'auto-a');
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.waitFor(() => {
      expect(a.peers.current()!.peers).toHaveLength(1);
      expect(b.peers.current()!.peers).toHaveLength(1);
    });
    expect(b.peers.current()!.peers[0]!.secret).toBe(a.peers.current()!.peers[0]!.secret);
    expect(b.peers.current()!.peers[0]!.hostId).toBe(a.peers.current()!.hostId);
    await call(a.handler, 'unlink', { hostId: b.peers.current()!.hostId });
    expect(b.peers.current()!.peers).toEqual([]);
    await vi.advanceTimersByTimeAsync(120_000);
    // A restarted inviter would offer again. The other computer still declines, and needs the proof first.
    const [small, large] = a.peers.current()!.hostId < b.peers.current()!.hostId ? [a, b] : [b, a];
    const offer = async (proof?: string) =>
      large.handler.fetch(
        new Request(`${large.origin}/control`, {
          method: 'POST',
          body: JSON.stringify({ type: 'link-auto', invite: await (await call(small.handler, 'prepare')).json() }),
          headers: proof ? { 'x-po-host-proof': proof } : {},
        }),
      );
    expect((await offer()).status).toBe(401);
    expect((await offer(small === a ? 'auto-a' : 'auto-b')).status).toBe(409);
    expect(a.peers.current()!.peers).toEqual([]);
    expect(b.peers.current()!.peers).toEqual([]);
  });
});

describe('sealed peer delivery', () => {
  it('seals delivery and acknowledgements and uses independent fresh epochs after reconnect', async () => {
    const a = await host('a');
    const b = await host('b');
    await link(a, b);
    const ac = a.peers.current()!;
    const ap = ac.peers[0]!;
    expect(ap.allowedSessionIds).toEqual([]);
    await a.bridge.updateLocal('source', 'Alice', ['Shared']);
    await b.bridge.updateLocal('target', 'Bob', ['Shared']);
    await a.bridge.refresh();
    await b.bridge.refresh();
    const metadata = a.bridge.metadataFor('source', 'peer/' + ap.hostId + '/target');
    const receive = vi.fn(async () => 'accepted' as const);
    const unregister = b.inboxes.register('target', receive);
    try {
      const envelope = {
        sourceSessionId: 'source',
        targetSessionId: 'target',
        type: 'po/session-delivery/envelope',
        payload: { text: 'private-message', metadata },
      };
      await sendSealedPeerEnvelope({ config: ac, peer: ap, envelope, hostCrypto: platform.hostCrypto, fetch: wire });
      await sendSealedPeerEnvelope({ config: ac, peer: ap, envelope, hostCrypto: platform.hostCrypto, fetch: wire });
      expect(receive).toHaveBeenCalledTimes(2);
      const inboxCalls = wire.mock.calls.filter(([url]) => {
        const target = url instanceof Request ? url.url : url instanceof URL ? url.href : url;
        return target.endsWith('/inbox');
      });
      expect(inboxCalls).toHaveLength(2);
      for (const [, init] of inboxCalls) {
        expect(init?.body).toBeTypeOf('string');
        expect(init?.body).not.toContain('private-message');
      }
      expect(inboxCalls[0]![1]!.body).not.toEqual(inboxCalls[1]![1]!.body);
      const epoch = await openPeerEpoch({ config: ac, peer: ap, hostCrypto: platform.hostCrypto, fetch: wire });
      expect(await epoch.channel.open({})).toEqual({ ok: false, failure: 'malformed' });
      const body = JSON.stringify(envelope);
      const plain = new Request(b.origin + '/inbox', {
        method: 'POST',
        headers: peerRequestHeaders(ac.hostId, ap, 'POST', '/inbox', body, undefined, platform.hostCrypto),
        body,
      });
      expect((await b.handler.fetch(plain)).status).toBe(401);
      await b.bridge.updateLocal('target', 'Bob', ['Other']);
      await expect(
        sendSealedPeerEnvelope({ config: ac, peer: ap, envelope, hostCrypto: platform.hostCrypto, fetch: wire }),
      ).rejects.toThrow();
      expect(receive).toHaveBeenCalledTimes(2);
    } finally {
      unregister();
    }
  });
});

describe('linked named-group transport', () => {
  it('authenticates adverts, refuses replay and third-host references, and delivers sealed messages both ways', async () => {
    const a = await host('groups-a');
    const b = await host('groups-b');
    await link(a, b);
    await a.bridge.updateLocal('session-a', 'Alice', ['Shared']);
    await b.bridge.updateLocal('session-b', 'Bob', ['Shared']);
    // Exchange through the real authenticated control route, not a direct merge.
    await a.bridge.refresh();
    await b.bridge.refresh();
    const config = a.peers.current()!;
    const peer = config.peers[0]!;
    const body = JSON.stringify({ type: 'groups', groups: a.bridge.advert() });
    const headers = peerRequestHeaders(
      config.hostId,
      peer,
      'POST',
      '/control',
      body,
      Date.now() + 100,
      platform.hostCrypto,
    );
    const request = () => new Request(`${b.origin}/control`, { method: 'POST', headers, body });
    expect((await b.handler.fetch(request())).status).toBe(200);
    expect((await b.handler.fetch(request())).status).toBe(409);
    const spoof = JSON.stringify({
      type: 'groups',
      groups: [{ reference: 'peer/third/session-c', name: 'Carol', groups: ['Shared'] }],
    });
    expect(
      (
        await b.handler.fetch(
          new Request(`${b.origin}/control`, {
            method: 'POST',
            headers: peerRequestHeaders(config.hostId, peer, 'POST', '/control', spoof, undefined, platform.hostCrypto),
            body: spoof,
          }),
        )
      ).status,
    ).toBe(403);
    const endpoints: Awaited<ReturnType<typeof createSessionDeliveryService>>[] = [];
    const releases: (() => void)[] = [];
    const admits = vi.fn(async () => undefined);
    try {
      for (const [current, sessionId] of [
        [a, 'session-a'],
        [b, 'session-b'],
      ] as const) {
        const self = `peer/${current.peers.current()!.hostId}/${sessionId}`;
        const groupCheck = createSessionGroupDeliveryAuthorizer({
          selfReference: self,
          groups: current.bridge.groups,
          peerReference: (key) => key,
        });
        const lifetime = Scope.makeUnsafe();
        lifetimes.push(lifetime);
        const communication = createPeerCommunication({
          runSend: Effect.runSync(FiberSet.makeRuntime().pipe(Scope.provide(lifetime))),
          local: {
            sessionId,
            publish: () => false,
            subscribe: () => () => undefined,
            onPeerReady: () => () => undefined,
            close: () => undefined,
          },
          config: () => current.peers.current(),
          hostCrypto: platform.hostCrypto,
          fetch: wire,
        });
        const endpoint = await createSessionDeliveryService({
          storage: await openDelivery(path.join(current.homeDirectory, 'delivery.sqlite')),
          recipientKey: sessionId,
          onError: vi.fn(),
          communication,
          authorizePeer: (key, metadata) =>
            current.bridge.metadataFor(sessionId, key) !== undefined && groupCheck(key, metadata),
          admitPrompt: admits,
        });
        endpoints.push(endpoint);
        releases.push(
          current.inboxes.register(sessionId, (source, kind, payload) => endpoint.receive!(source, kind, payload)),
        );
      }
      const targetB = `peer/${b.peers.current()!.hostId}/session-b`;
      const targetA = `peer/${a.peers.current()!.hostId}/session-a`;
      await endpoints[0]!.deliver({
        deliveryId: 'wire-a-b',
        recipientKey: targetB,
        kind: 'message',
        prompt: 'hello',
        metadata: a.bridge.metadataFor('session-a', targetB),
      });
      await endpoints[1]!.deliver({
        deliveryId: 'wire-b-a',
        recipientKey: targetA,
        kind: 'message',
        prompt: 'reply',
        metadata: b.bridge.metadataFor('session-b', targetA),
      });
      expect(await endpoints[0]!.waitForAdmission('wire-a-b')).toBe('admitted');
      expect(await endpoints[1]!.waitForAdmission('wire-b-a')).toBe('admitted');
      expect(admits).toHaveBeenCalledTimes(2);
      await call(a.handler, 'unlink', { hostId: peer.hostId });
      expect(a.bridge.peersFor('session-a')).toEqual([]);
      expect(b.bridge.peersFor('session-b')).toEqual([]);
    } finally {
      for (const release of releases) release();
      for (const endpoint of endpoints) await endpoint.close();
    }
  });
});
