import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import fs from 'node:fs';
import { createServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import os from 'node:os';
import path from 'node:path';

import { AsyncContext, HostCrypto } from '@agimon-ai/po-contract';
import { poApiCallerFrom } from '@agimon-ai/po-core/packageApi';
import { PoServerScope } from '@agimon-ai/po-core/serverPlugin';
import { createPoDb, PO_DB_CONTRACT, PO_DB_READINESS_CONTRACT } from '@agimon-ai/po-db';
import { createFederationHomeAccess, FEDERATION_DB_PREFIX } from '@agimon-ai/po-federation';
import federationMigrations from '@agimon-ai/po-federation/extensions/migrations.sqlite';
import federationModels from '@agimon-ai/po-federation/extensions/models.sqlite';
import {
  createNodePlatform,
  NodePlatformLive,
  nodeWebSecurityCrypto,
  openNodeSqliteDatabase,
} from '@agimon-ai/po-host-node';
import { createRemoteRuntime, type RemoteRuntime, type RemoteRuntimeOptions } from '@agimon-ai/po-remote';
import { attestationBytes } from '@agimon-ai/po-web-security';
import {
  federationDigest,
  federationKeyThumbprint,
  signEnvelope,
  verifyEnvelope,
} from '@agimon-ai/po-web-security/deviceProof';
import { createClientHandshake } from '@agimon-ai/po-web-security/nodeSealedChannel';
import { Effect } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer } from 'ws';

import { cliFederationPlatform, openFederationAuthority } from '../../src/builders/server/federation';
import { nodeChat } from './federationChat';
import { cloudChatRelay } from './federationChatRelay';
import { remoteStores } from './remoteStores';

const directories: string[] = [];
const runtimes: RemoteRuntime[] = [];
afterEach(async () => {
  for (const runtime of runtimes.splice(0)) await runtime.close();
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});
async function fixture(
  claimed: boolean,
  mounted = true,
  rosterPinned = false,
  chat?: Awaited<ReturnType<typeof nodeChat>>,
) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'po-cli-federation-'));
  directories.push(home);
  const host = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const account = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const issuerKey = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const spki = (key: typeof host.publicKey) => key.export({ format: 'der', type: 'spki' }).toString('base64url');
  const publicKey = spki(host.publicKey);
  const issuer = 'https://identity.example';
  const person = { issuer, subject: chat ? 'guest' : 'owner' };
  const jwks = { keys: [{ ...issuerKey.publicKey.export({ format: 'jwk' }), kid: 'issuer-key' }] };
  if (claimed) {
    const directory = path.join(home, '.po', 'web');
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(
      path.join(directory, 'hub-trust.json'),
      JSON.stringify({
        hostId: publicKey,
        publicKey,
        owner: { issuer, subject: 'owner' },
        ownerNetworkId: 'personal-org',
        issuers: [{ issuer, jwks, ...(rosterPinned ? { rosterPublicKey: spki(issuerKey.publicKey) } : {}) }],
        pins: [
          { person, deviceKeyId: 'account', publicKey: spki(account.publicKey), revocationEpoch: 0, source: 'qr' },
        ],
        usedProofs: [],
      }),
    );
  }
  const issuerFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : input.toString();
    expect(url.startsWith(issuer)).toBe(true);
    expect(init?.redirect).toBe('manual');
    if (url.endsWith('/device-key')) {
      const body = JSON.parse(init!.body as string) as { proof: Parameters<typeof verifyEnvelope>[2] };
      expect(verifyEnvelope(publicKey, 'po/host-request/v1', body.proof, Date.now(), nodeWebSecurityCrypto)).toBe(true);
      return Response.json({
        ...person,
        keyId: 'account',
        publicKey: spki(account.publicKey),
        revoked: false,
        revocationEpoch: 0,
        trust: 'tofu',
        organizationId: null,
      });
    }
    if (url.includes('/revocations?after=')) return Response.json([]);
    if (
      url === `${issuer}/api/networks/personal-org/network/vault.get` ||
      url === `${issuer}/api/networks/personal-org/network/vault.member.get`
    ) {
      const proof = JSON.parse(new Headers(init?.headers).get('x-po-host-proof')!) as Parameters<
        typeof verifyEnvelope
      >[2];
      expect(verifyEnvelope(publicKey, 'po/host-request/v1', proof, Date.now(), nodeWebSecurityCrypto)).toBe(true);
      expect(proof.payload).toMatchObject({
        networkId: 'personal-org',
        destination: 'po-cloud',
        path: new URL(url).pathname,
        bodyHash: federationDigest(init!.body as string, nodeWebSecurityCrypto),
      });
      return Response.json({ ok: true, record: { value: 'shared', revision: 1 } });
    }
    if (url.endsWith('/jwks')) return Response.json(jwks);
    return new Response(null, { status: 404 });
  });
  const forward = vi.fn(async (request: Request) => Response.json({ caller: poApiCallerFrom(request.headers) }));
  const options: RemoteRuntimeOptions = {
    path: createNodePlatform().path,
    asyncContext: Effect.runSync(Effect.provide(AsyncContext, NodePlatformLive)),
    hostCrypto: Effect.runSync(Effect.provide(HostCrypto, NodePlatformLive)),
    createRemoteServer: (onRequest, tls) =>
      tls === undefined ? createServer(onRequest) : createHttpsServer(tls, onRequest),
    createWebSocketServer: (options) => new WebSocketServer(options),
    ...(await remoteStores(home)),
    homeDirectory: home,
    registrationToken: 'token',
    bundleTrust: () => ({ publicKey, revision: 1 }),
    onNotice: () => {},
    forward: chat?.forward ?? forward,
    federationPlatform: {
      team: () => chat?.team,
      ...cliFederationPlatform({
        crossPersonChat: !!chat,
        sqlite: createNodePlatform().sqlite,
        fetch: issuerFetch as typeof fetch,
        hub: chat?.hub ?? {
          workspaces: () => [{ id: 'workspace', root: '/workspace' }],
          session: () => undefined,
          apiOperation: (_mount, base, method, path) =>
            mounted && base === 'test' && method === 'POST' && path === '/run' ? 'test.workspace.run' : undefined,
        },
        publicKey: () => publicKey,
        attest: (tag, fields) =>
          sign('sha256', attestationBytes(tag, fields), { key: host.privateKey, dsaEncoding: 'ieee-p1363' }).toString(
            'base64url',
          ),
      }),
    },
    acceptProtocol: () => false,
    launchTunnel: async ({ acceptOrigin }) => {
      acceptOrigin?.('https://remote.example');
      return { ok: true, publicOrigin: 'https://remote.example', stop: async () => {} };
    },
  };
  if (chat) {
    const db = await openNodeSqliteDatabase(path.join(home, '.po', 'web', 'federation.sqlite'));
    try {
      await (await createFederationHomeAccess(db)).share('workspace', person, ['view', 'edit']);
    } finally {
      await db.close();
    }
  }
  let runtime = createRemoteRuntime(options);
  runtimes.push(runtime);
  async function pair() {
    await runtime.remote.enable();
    const code = runtime.remote.mintPairing()!.code;
    const pending = runtime.remote.claim({
      code,
      userAgent: 'test phone',
      edgeIp: undefined,
      sourceAddress: undefined,
    });
    if (!pending.ok) throw new Error('Pairing failed');
    runtime.remote.approve(pending.requestId);
    const paired = runtime.remote.redeem(pending.requestId)!;
    const handshake = createClientHandshake(nodeWebSecurityCrypto);
    const channel = handshake.accept(runtime.remote.channelPublicKey()!)!;
    runtime.remote.openChannel(paired.record.id, 'http', handshake.publicKey);
    return { paired, channel };
  }
  let connection = chat ? undefined : await pair();
  const target = '/api/workspaces/workspace/plugins/test/run';
  const now = Date.now();
  const seconds = Math.floor(now / 1000);
  function identityToken(org: string) {
    const jwtPrefix = [
      Buffer.from(JSON.stringify({ alg: 'ES256', kid: 'issuer-key' })).toString('base64url'),
      Buffer.from(
        JSON.stringify({
          iss: issuer,
          sub: person.subject,
          aud: 'personal-org',
          org,
          org_role: chat ? 'member' : 'owner',
          cnf: { jkt: federationKeyThumbprint(spki(account.publicKey), nodeWebSecurityCrypto) },
          iat: seconds,
          exp: seconds + 600,
          jti: 'token',
          revocation_epoch: 0,
        }),
      ).toString('base64url'),
    ].join('.');
    return `${jwtPrefix}.${sign('sha256', Buffer.from(jwtPrefix), { key: issuerKey.privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url')}`;
  }
  const token = identityToken('personal-org');
  const envelope = signEnvelope(
    account.privateKey,
    'po/request/v1',
    {
      ...person,
      deviceKeyId: 'account',
      tokenHash: federationDigest(token, nodeWebSecurityCrypto),
      destinationHostId: publicKey,
      networkId: 'personal-org',
      workspaceId: 'workspace',
      method: 'POST',
      canonicalTarget: target,
      bodyDigest: federationDigest('{}', nodeWebSecurityCrypto),
      issuedAt: now,
      expiresAt: now + 60_000,
      nonce: 'nonce',
    },
    nodeWebSecurityCrypto,
  );
  const send = async (headers: [string, string][]) => {
    if (!connection) throw new Error('No paired device for a Cloud participant');
    const sealed = connection.channel.seal(
      Buffer.from(
        JSON.stringify({ v: 1, method: 'POST', target, headers, body: Buffer.from('{}').toString('base64') }),
      ),
    );
    if (!sealed.ok) throw new Error('Seal failed');
    const response = await runtime.fetchLocal(
      new Request('http://po.local/api/remote/request', {
        method: 'POST',
        headers: { cookie: `__Host-po_device=${connection.paired.token}`, 'content-type': 'application/json' },
        body: JSON.stringify(sealed.envelope),
      }),
    );
    const opened = connection.channel.open(await response.json());
    if (!opened.ok) throw new Error('Open failed');
    const inner = JSON.parse(Buffer.from(opened.plaintext).toString()) as { status: number; body: string };
    return { status: inner.status, body: JSON.parse(Buffer.from(inner.body, 'base64').toString()) as unknown };
  };
  return {
    send,
    connectCloud: () => cloudChatRelay(publicKey, host.privateKey, (request) => runtime.fetchLocal(request)),
    signedChat(action: string, args?: unknown, org = 'personal-org') {
      const identity = identityToken(org);
      const method = args === undefined ? 'GET' : 'POST';
      const body = JSON.stringify(args);
      const canonicalTarget = '/api/workspaces/workspace/sessions/room/chat/' + action;
      const proof = signEnvelope(
        account.privateKey,
        'po/request/v1',
        {
          ...envelope.payload,
          tokenHash: federationDigest(identity, nodeWebSecurityCrypto),
          sessionId: 'room',
          method,
          canonicalTarget,
          bodyDigest: federationDigest(body ?? '', nodeWebSecurityCrypto),
          nonce: crypto.randomUUID(),
        },
        nodeWebSecurityCrypto,
      );
      return {
        url: 'https://node.example' + canonicalTarget,
        method,
        body,
        headers: Object.entries({
          'x-po-identity-token': identity,
          'x-po-federation-envelope': JSON.stringify(proof),
          'x-po-api-caller-federation': JSON.stringify({ principal: { issuer, subject: 'owner' } }),
        }),
      };
    },
    async restart() {
      await runtime.close();
      runtimes.splice(runtimes.indexOf(runtime), 1);
      runtime = createRemoteRuntime(options);
      runtimes.push(runtime);
      connection = await pair();
    },
    forward,
    accountCall: (operation: string, input: unknown, grant?: unknown) => runtime.accountCall?.(operation, input, grant),
    issuerFetch,
    headers: [
      ['x-po-identity-token', token],
      ['x-po-federation-envelope', JSON.stringify(envelope)],
    ] as [string, string][],
    person,
  };
}

describe('CLI default federation boundary inside sealed transport', () => {
  it('returns typed unavailable for an unmounted or uncontracted package', async () => {
    const f = await fixture(true, false);
    expect(await f.send(f.headers)).toEqual({
      status: 503,
      body: { status: 'unavailable', reason: 'package-not-mounted' },
    });
    expect(f.forward).not.toHaveBeenCalled();
  });
  it('unclaimed hub refuses signed-in requests without contacting an unpinned issuer', async () => {
    const f = await fixture(false);
    expect((await f.send(f.headers)).status).toBe(401);
    expect(f.forward).not.toHaveBeenCalled();
    expect(f.issuerFetch).not.toHaveBeenCalled();
  });
  it('claimed hub verifies issuer, feed, local pin and proof before forwarding caller stamps; replay refused', async () => {
    const f = await fixture(true);
    const response = await f.send(f.headers);
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      caller: { principal: f.person, org: 'personal-org', device: { keyId: 'account' }, locality: 'remote' },
    });
    expect((await f.send(f.headers)).status).toBe(401);
    await f.restart();
    expect((await f.send(f.headers)).status).toBe(401);
    expect(f.forward).toHaveBeenCalledTimes(1);
  });
  it('legacy sealed callers stay unchanged and cannot forge federation stamps', async () => {
    const f = await fixture(false);
    const response = await f.send([
      [
        'x-po-api-caller-federation',
        JSON.stringify({ principal: f.person, org: 'personal-org', device: { keyId: 'fake' } }),
      ],
    ]);
    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      caller: { locality: 'remote', deviceId: expect.any(String), stepUp: 'not-required' },
    });
  });
  it('signs shared and member vault calls to the account cloud and sends nothing else', async () => {
    const f = await fixture(true, true, true);
    expect(await f.accountCall('vault.get', { namespace: 'a', key: 'b' })).toEqual({
      ok: true,
      record: { value: 'shared', revision: 1 },
    });
    expect(await f.accountCall('vault.member.get', { namespace: 'a', key: 'b' })).toEqual({
      ok: true,
      record: { value: 'shared', revision: 1 },
    });
    const fakeGrant = { tag: 'po/grant/v1', payload: { grantId: 'g-1' }, signature: 'sig' };
    expect(await f.accountCall('vault.member.get', { namespace: 'a', key: 'b' }, fakeGrant)).toEqual({
      ok: true,
      record: { value: 'shared', revision: 1 },
    });
    const lastCall = f.issuerFetch.mock.calls.at(-1);
    expect(JSON.parse(lastCall?.[1]?.body as string)).toEqual({ namespace: 'a', key: 'b', grant: fakeGrant });
    const calls = f.issuerFetch.mock.calls.length;
    expect(await f.accountCall('vault.get', { namespace: 'a', key: 'b' }, fakeGrant)).toBeUndefined();
    expect(await f.accountCall('coordinator.vote', {})).toBeUndefined();
    expect(f.issuerFetch.mock.calls.length).toBe(calls);
  });
  it('has no account to call while the hub is unclaimed', async () => {
    const f = await fixture(false);
    expect(await f.accountCall('vault.get', { namespace: 'a', key: 'b' })).toBeUndefined();
    expect(f.issuerFetch).not.toHaveBeenCalled();
  });
});

it('binds the chat join operation to the live destination, not query parameters or arbitrary actions', async () => {
  const options: Parameters<typeof cliFederationPlatform>[0] = {
    sqlite: createNodePlatform().sqlite,
    fetch,
    publicKey: () => undefined,
    attest: () => undefined,
    hub: {
      workspaces: () => [{ id: 'w', root: '/w' }],
      session: (id) => (id === 's' ? ({ workspaceId: 'w' } as never) : undefined),
    },
  };
  const platform = cliFederationPlatform({ ...options, crossPersonChat: true });
  const url = 'https://host/api/workspaces/w/sessions/s/chat/join';
  const disabled = cliFederationPlatform(options);
  expect(await disabled.resolve(new Request(url))).toBeUndefined();
  const post = (action: string) => new Request(url.replace('/join', '/' + action), { method: 'POST' });
  expect(await disabled.resolve(post('post'))).toBeUndefined();
  expect(await disabled.resolve(post('observe'))).toMatchObject({ operation: 'chat.observe' });
  expect(await platform.resolve(new Request(url))).toEqual({
    workspaceId: 'w',
    sessionId: 's',
    operation: 'chat.join',
  });
  for (const path of [url + '?operation=other', url.replace('/s/', '/other/'), url.replace('/join', '/prompt')])
    expect(await platform.resolve(new Request(path))).toBeUndefined();
  expect(await platform.resolve(new Request(url, { method: 'POST' }))).toBeUndefined();
});

it('uses the mounted route operation, not a method/path string or caller input', async () => {
  const platform = cliFederationPlatform({
    sqlite: createNodePlatform().sqlite,
    fetch,
    publicKey: () => undefined,
    attest: () => undefined,
    hub: {
      workspaces: () => [{ id: 'w', root: '/w' }],
      session: () => undefined,
      apiOperation: (_mount, base, method, path) =>
        base === 'calendar' && method === 'GET' && path === '/events/one' ? 'calendar.workspace.get' : undefined,
    },
  });
  expect(
    await platform.resolve(new Request('https://host/api/workspaces/w/plugins/calendar/events/one?operation=evil')),
  ).toEqual({ workspaceId: 'w', operation: 'calendar.workspace.get' });
  expect(
    await platform.resolve(new Request('https://host/api/workspaces/w/plugins/missing/events/one')),
  ).toBeUndefined();
  expect(await platform.resolve(new Request('https://host/api/workspaces/w/plugins/calendar/unknown'))).toBeUndefined();
});

it('publishes exactly one federation generation without a SQLite service', async () => {
  const db = createPoDb({ database: await openNodeSqliteDatabase(':memory:') });
  const host = await PoServerScope.open('host');
  try {
    await db
      .namespace(FEDERATION_DB_PREFIX, { ownerPackage: '@agimon-ai/po-federation' })
      .migrate(federationMigrations[0].migrations, { sqlite: federationModels });
    await host.bind(PO_DB_CONTRACT, db);
    const open = () => openFederationAuthority(host.service());
    await expect(open()).rejects.toThrow('not ready');
    await host.bind(PO_DB_READINESS_CONTRACT, { ready: async () => {} });
    const namespace = await open();
    expect(namespace.prefix).toBe(FEDERATION_DB_PREFIX);
    const connection = db.connection;
    const marker = await connection.get(`SELECT generation FROM ${FEDERATION_DB_PREFIX}_authority`);
    expect(marker).toBeDefined();
    for (const name of [
      'replay',
      'shares',
      'consent',
      'feed',
      'work',
      'admissions',
      'provider_consents',
      'host_pair_grants',
    ])
      expect(await connection.get(`SELECT count(*) AS n FROM ${FEDERATION_DB_PREFIX}_${name}`)).toEqual({ n: 0 });
    expect(await connection.get(`SELECT count(*) AS n FROM ${FEDERATION_DB_PREFIX}_authority`)).toEqual({ n: 1 });
    expect((await open()).prefix).toBe(namespace.prefix);
    expect(await connection.get(`SELECT generation FROM ${FEDERATION_DB_PREFIX}_authority`)).toEqual(marker);
    expect(await connection.get(`SELECT 1 FROM ${FEDERATION_DB_PREFIX}_host_pair_grants`)).toBeUndefined();
  } finally {
    await host.dispose();
    await db.close();
  }
});

it('authenticates a Cloud participant against a live Node journal and fences observation on revocation', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'po-node-chat-'));
  directories.push(home);
  const chat = await nodeChat(home, 'https://identity.example');
  try {
    const { connectCloud, signedChat, person } = await fixture(true, true, false, chat);
    const relay = await connectCloud();
    try {
      const query = (action: string, args?: unknown) => relay.request(signedChat(action, args));
      const join = () => query('join');
      const observe = () => query('observe', { limit: 20 });
      const denied = await join();
      expect(denied.status, await denied.clone().text()).toBe(404);
      expect(await (await chat.share(['guest'], [])).json()).toMatchObject({ level: 'own' });
      const foreign = await relay.request(signedChat('join', undefined, 'other-org'));
      expect(foreign.status).toBe(401);
      expect(await foreign.text()).not.toContain('room');
      const proof = signedChat('join');
      expect(await (await relay.request(proof)).json()).toMatchObject({ level: 'view' });
      expect((await relay.request(proof)).status).toBe(401);
      const altered = signedChat('observe', { limit: 20 });
      expect((await relay.request({ ...altered, body: '{}' })).status).toBe(401);
      const read = await observe();
      expect(read.status, await read.clone().text()).toBe(200);
      const { audienceRevision, participationRevision } = (await read.json()) as {
        audienceRevision: number;
        participationRevision: number;
      };
      const clientRequestId = '00000000-0000-7000-8000-000000000001';
      const expiresAt = Date.now() + 60000;
      const message = 'from Cloud';
      const payloadDigest = createHash('sha256')
        .update(
          JSON.stringify([
            'room',
            clientRequestId,
            expiresAt,
            audienceRevision,
            participationRevision,
            'people_only',
            message,
            [],
            [],
          ]),
        )
        .digest('hex');
      const post = () =>
        query('post', {
          clientRequestId,
          expiresAt,
          audienceRevision,
          participationRevision,
          message,
          payloadDigest,
          quotes: [],
          stagedIds: [],
        });
      expect((await post()).status).toBe(403);
      expect((await chat.share([], ['guest'])).status).toBe(200);
      expect(await (await join()).json()).toMatchObject({ level: 'interact' });
      expect((await chat.share([], [], 'guest')).status).toBe(403);
      const sent = await post();
      expect(sent.status, await sent.clone().text()).toBe(200);
      expect(await (await observe()).json()).toMatchObject({
        events: [{ actorId: JSON.stringify([person.issuer, person.subject]), body: message }],
      });
      const pause = chat.holdObservation();
      const pending = observe();
      try {
        await pause.started();
        expect((await chat.share([], [])).status).toBe(200);
      } finally {
        pause.resume();
      }
      const fenced = await pending;
      expect(fenced.status).toBe(403);
      expect(await fenced.text()).not.toContain(message);
      for (const request of [observe, join, post]) expect((await request()).status).toBe(404);
      expect(chat.promptCount()).toBe(0);
      for (const id of ['po-cloud', relay.hostId])
        expect(relay.wire.map((frame) => JSON.parse(frame))).toContainEqual(
          expect.objectContaining({ destinationHostId: id, sealed: expect.any(Object) }),
        );
      expect(relay.wire.join('')).not.toContain(message);
    } finally {
      relay.close();
    }
  } finally {
    await chat.close();
  }
});
