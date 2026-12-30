import { generateKeyPairSync, sign } from 'node:crypto';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';

import { identityProofFields, type FederationProviderConsent, type IdentityProof } from '@agimon-ai/po-core';
import { nodeWebSecurityCrypto } from '@agimon-ai/po-host-node';
import {
  forwardRelayTraffic,
  createCapabilityManifest,
  initialRosterState,
  type FederationTransport,
} from '@agimon-ai/po-mesh';
import {
  createFederationVerifier,
  federationKeyThumbprint,
  signEnvelope,
  verifyDeviceSignature,
} from '@agimon-ai/po-web-security/deviceProof';
import { expect, it, vi } from 'vitest';

import { cloudExecutionTransport, EXECUTION_PACKAGE } from '../src/composition/cloudExecutionTransport';
import { cloudRoute, cloudProof } from '../src/composition/cloudRouting';
import { CloudNetworkStorage } from '../src/composition/network';
import { createCloudFederationTransport, createCloudRelay } from '../src/composition/networkRelay';

const source = { org: 'org', workspaceId: 'space', sessionId: 'coordinator', parentGeneration: 3 };
const target = { networkId: 'org', hostId: 'node' };
const principal = { issuer: 'https://issuer.example', subject: 'owner' };
const claims = { orgIncarnation: 3, orgRoleRevision: 1, orgRevocationEpoch: 2 };
const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
function keys() {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  return {
    publicKey: publicKey.export({ type: 'spki', format: 'der' }).toString('base64url'),
    privateKey,
    jwk: publicKey.export({ format: 'jwk' }),
    sign: (bytes: Uint8Array) =>
      sign('sha256', bytes, { key: privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url'),
  };
}
function fixture(directoryOnly = false) {
  const issuer = keys(),
    device = keys(),
    cloud = keys(),
    node = keys();
  const authority = {
    ...claims,
    devicePublicKey: device.publicKey,
    trust: 'approved' as const,
    revocationEpoch: 1,
    deviceRevoked: false,
  };
  const now = Date.now();
  const expiresAt = now + 600_000;
  const roster = initialRosterState('org');
  roster.hostTrust = { cloud: 'issuer-cloud', node: 'issuer-member' };
  roster.hosts = [cloud, node].map(({ publicKey }, index) => ({
    hostId: index ? 'node' : 'cloud',
    publicKey,
    networkId: 'org',
    owner: principal,
    enrollmentGeneration: index ? 5 : 1,
    issuedAt: now,
    expiresAt,
    deviceKeyId: 'key',
    endpoints: [],
    voter: false,
  }));
  const ops = directoryOnly
    ? ['directory.discover']
    : ['execution.probe', 'execution.read', 'execution.observe', 'execution.admit', 'execution.control'];
  const manifests = new Map(
    roster.hosts.map(({ hostId }) => [
      hostId,
      createCapabilityManifest({
        networkId: 'org',
        hostId,
        now,
        templates: [],
        packages: [
          {
            name: EXECUTION_PACKAGE,
            version: '1',
            contractFingerprint: 'a'.repeat(64),
            operations: [{ scope: 'workspace', names: ops }],
          },
        ],
      }),
    ]),
  );
  const grants = (directoryOnly ? [ops] : [ops.slice(0, 3), ops.slice(3)]).map((operations, i) =>
    signEnvelope(
      device.privateKey,
      'po/grant/v1',
      {
        ...principal,
        ...claims,
        grantId: i ? 'write' : 'read',
        networkId: 'org',
        workspaceId: 'space',
        deviceKeyId: 'key',
        callingHostId: 'cloud',
        targetHostId: 'node',
        callingEnrollmentGeneration: 1,
        targetEnrollmentGeneration: 5,
        issuedAt: now,
        expiresAt,
        notBefore: now,
        revocationEpoch: 1,
        redelegable: false as const,
        operations,
        constraints: { package: EXECUTION_PACKAGE, sessionId: 'coordinator', parentGeneration: 3 },
      },
      nodeWebSecurityCrypto,
    ),
  );
  const consent: FederationProviderConsent = {
    workspaceId: 'space',
    owner: principal,
    providerHostId: 'node',
    packageName: EXECUTION_PACKAGE,
    createdAt: now,
    expiresAt,
    grants,
  };
  const state = { consents: [consent], manifests };
  const starter = vi.fn(() => ({ ...principal, org: 'org', incarnation: 3 }));
  const mint = vi.fn(async (request: Request) => {
    expect(request.url).toBe(principal.issuer + '/api/auth/delegated-token');
    const proof = (await request.json()) as IdentityProof;
    expect(
      verifyDeviceSignature(
        cloud.publicKey,
        'po/identity-mint/v1',
        identityProofFields(principal.issuer, principal.subject, 'delegate', proof),
        proof.signature,
        nodeWebSecurityCrypto,
      ),
    ).toBe(true);
    const iat = Math.floor(now / 1000);
    const content =
      encode({ alg: 'ES256', kid: 'key' }) +
      '.' +
      encode({
        ...claims,
        iss: principal.issuer,
        sub: principal.subject,
        org: 'org',
        aud: 'org',
        org_role: 'owner',
        grant: proof.grant!.payload.grantId,
        act: { hostId: 'cloud', enrollmentGeneration: 1 },
        iat,
        exp: iat + 300,
        jti: 'id',
        revocation_epoch: 1,
        cnf: { jkt: federationKeyThumbprint(cloud.publicKey, nodeWebSecurityCrypto) },
      });
    return Response.json(content + '.' + issuer.sign(Buffer.from(content)));
  });
  const request = vi.fn<FederationTransport['request']>(async () => Response.json({ ok: true }));
  const service = cloudExecutionTransport(source, {
    directoryOnly,
    issuer: principal.issuer,
    hostId: 'cloud',
    starter,
    refresh: async () => state,
    roster: () => roster,
    authority: async () => authority,
    sign: cloud.sign,
    mint,
    transport: { request },
  });
  return { service, state, starter, mint, request, authority, consent, roster, cloud, node, issuer, device };
}

it('lists host-qualified metadata and makes a C4 request accepted by the destination verifier', async () => {
  const { service, request, cloud, issuer, authority, consent } = fixture();
  expect(await service.accepts(consent)).toBe(true);
  expect(await service.candidates()).toEqual(
    consent.grants.map(({ payload: g }) => ({
      host: target,
      workspaceId: 'space',
      enrollmentGeneration: 5,
      grantId: g.grantId,
      operations: g.operations,
    })),
  );
  const input = { attemptId: 'attempt' };
  expect(await service.dispatch(target, 'read', input, 'read')).toEqual({ status: 200, body: { ok: true } });
  const [destination, wire] = request.mock.calls[0]!;
  expect(destination).toEqual(target);
  const headers = new Headers(wire.headers);
  const jwks = {
    keys: [{ kty: 'EC' as const, crv: 'P-256' as const, kid: 'key', x: issuer.jwk.x!, y: issuer.jwk.y! }],
  };
  const verifier = createFederationVerifier({
    crypto: nodeWebSecurityCrypto,
    hostId: 'node',
    now: Date.now,
    issuer: async () => ({ issuer: principal.issuer, jwks }),
    saveIssuer: async () => {},
    fetchJwks: async () => jwks,
    authority: async () => authority,
    hostKey: async () => cloud.publicKey,
    hostEnrollmentGeneration: async (id) => (id === 'node' ? 5 : 1),
    replay: { admit: async () => true },
    authorize: async () => true,
  });
  expect(JSON.parse(wire.body!)).toEqual({ sessionId: 'coordinator', parentGeneration: 3, input });
  expect(
    await verifier.verify({
      org: 'org',
      networkId: 'org',
      workspaceId: 'space',
      method: wire.method,
      canonicalTarget: '/api/network/workspaces/space/execution/read',
      operation: 'execution.read',
      token: headers.get('x-po-identity-token')!,
      grant: JSON.parse(headers.get('x-po-federation-grant')!),
      envelope: JSON.parse(headers.get('x-po-federation-envelope')!),
      body: wire.body!,
    }),
  ).toMatchObject({ via: { callingHostId: 'cloud', grantId: 'read' }, principal });
});

it('never infers authority from membership, discovery or a grant for another operation', async () => {
  const { service, state, mint } = fixture();
  for (const result of [
    await service.dispatch(target, 'admit', {}, 'read'),
    await service.dispatch({ ...target, networkId: 'other' }, 'read', {}, 'read'),
    await service.dispatch(target, 'control', {}, 'write', true),
    await service.dispatch(target, 'admit', { kind: 'child' }, 'write'),
  ])
    expect(result.status).toBe(403);
  state.consents = [];
  expect(await service.candidates()).toEqual([]);
  expect((await service.dispatch(target, 'admit', {}, 'write')).status).toBe(403);
  expect(mint).not.toHaveBeenCalled();
});

it('refuses stale, mixed or incomplete consent pairs at storage and use', async () => {
  for (const change of [
    'revocation',
    'generation',
    'coordinator',
    'local',
    'remote',
    'pair',
    'scope',
    'signer',
    'mixed',
    'person',
  ]) {
    const { service, consent, authority, roster, starter, state, device } = fixture();
    if (change === 'revocation') authority.deviceRevoked = true;
    if (change === 'generation') roster.hosts[1]!.enrollmentGeneration = 6;
    if (change === 'coordinator') starter.mockReturnValue({ ...principal, org: 'org', incarnation: 4 });
    if (change === 'local') state.manifests.delete('cloud');
    if (change === 'remote') state.manifests.get('node')!.packages[0]!.operations = [];
    if (change === 'pair') consent.grants.pop();
    if (change === 'person') roster.hosts[1]!.owner = { ...principal, subject: 'other' };
    if (change === 'signer') authority.devicePublicKey = keys().publicKey;
    if (change === 'scope' || change === 'mixed') {
      const g = consent.grants[0]!.payload;
      if (change === 'scope') g.constraints.sessionId = 'other';
      else g.operations.push('execution.admit');
      consent.grants[0] = signEnvelope(device.privateKey, 'po/grant/v1', g, nodeWebSecurityCrypto);
    }
    expect(await service.accepts(consent), change).toBe(false);
    expect(await service.candidates(), change).toEqual([]);
  }
});

it('rechecks consent and enrollment after mint and never retries an uncertain dispatch', async () => {
  for (const change of ['revoke', 'rotate', 'uncertain']) {
    const { service, state, request, mint, roster } = fixture();
    const original = mint.getMockImplementation()!;
    mint.mockImplementationOnce(async (req) => {
      const result = await original(req);
      if (change === 'revoke') state.consents = [];
      if (change === 'rotate') roster.hosts[1]!.enrollmentGeneration = 6;
      return result;
    });
    request.mockRejectedValueOnce(new Error('uncertain'));
    const result = service.dispatch(target, 'admit', {}, 'write');
    if (change === 'uncertain') await expect(result).rejects.toThrow('uncertain');
    else expect((await result).status).toBe(403);
    expect(request).toHaveBeenCalledTimes(change === 'uncertain' ? 1 : 0);
  }
});

it('sends readiness only on a delegated probe and never sends when issuer minting is refused', async () => {
  const { service, request, mint } = fixture();
  await service.dispatch(target, 'probe', { kind: 'session' }, 'read', true);
  expect(JSON.parse(request.mock.calls[0]![1].body!)).toMatchObject({ readiness: true });
  mint.mockResolvedValueOnce(new Response(null, { status: 403 }));
  expect((await service.dispatch(target, 'probe', {}, 'read')).status).toBe(403);
  expect(request).toHaveBeenCalledTimes(1);
});

vi.mock('virtual:po-capabilities', () => ({
  default: {
    packages: [
      {
        name: '@agimon-ai/po-network',
        version: '1',
        contractFingerprint: 'f'.repeat(64),
        operations: [{ scope: 'workspace', names: ['directory.discover', 'execution.probe', 'other.get'] }],
      },
    ],
    templates: [],
  },
}));

it('only advertises installed execution operations with explicit rollout', async () => {
  const { CloudCapabilities } = await import('../src/composition/capabilities');
  const { CloudNetworkStorage } = await import('../src/composition/network');
  const { cloud, roster } = fixture();
  const value = JSON.stringify({
    publicKey: cloud.publicKey,
    privateKey: cloud.privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
  });
  const storage = {
    sql: { exec: () => ({ toArray: () => [{ value }] }) },
    transactionSync: (fn: () => unknown) => fn(),
  } as unknown as ConstructorParameters<typeof CloudCapabilities>[1];
  for (const enabled of [false, true]) {
    const capabilities = new CloudCapabilities(new CloudNetworkStorage(storage), storage, 'cloud', enabled, !enabled);
    const manifest = await capabilities.own(roster);
    await capabilities.directory();
    expect(manifest.payload.packages[0]!.operations[0]!.names).toEqual(
      enabled ? ['execution.probe', 'other.get'] : ['directory.discover', 'other.get'],
    );
  }
});

it('uses a distinct session-bound C5 directory grant on a private host, never an execution grant', async () => {
  const { service, consent, state, roster, request } = fixture(true);
  const input = { kind: 'sessions', workspaceId: 'space', groupIds: ['g' + '1'.repeat(64)] };
  expect(await service.accepts(consent)).toBe(true);
  expect((await service.dispatch(target, 'probe', input, 'read')).status).toBe(403);
  expect((await service.dispatch(target, 'discover', input, 'read')).status).toBe(200);
  const [host, wire] = request.mock.calls[0]!;
  expect(host).toEqual(target);
  expect(wire.url).toBe('https://po.local/api/network/workspaces/space/directory/discover');
  expect(JSON.parse(wire.body!)).toEqual({ sessionId: 'coordinator', parentGeneration: 3, input });
  expect(JSON.parse(new Headers(wire.headers).get('x-po-federation-grant')!).payload.operations).toEqual([
    'directory.discover',
  ]);
  roster.hosts[1]!.enrollmentGeneration = 6;
  expect((await service.dispatch(target, 'discover', input, 'read')).status).toBe(403);
  roster.hosts[1]!.enrollmentGeneration = 5;
  request.mockImplementationOnce(async () => {
    state.consents = [];
    return Response.json({ sessions: [{ name: 'private' }] });
  });
  expect((await service.dispatch(target, 'discover', input, 'read')).status).toBe(403);
});

it('seals directory C4, grant and private results over a no-origin link and checks the destination proof', async () => {
  const { service, request, cloud, node, roster, issuer, authority } = fixture(true);
  const jwks = {
    keys: [{ kty: 'EC' as const, crv: 'P-256' as const, kid: 'key', x: issuer.jwk.x!, y: issuer.jwk.y! }],
  };
  const verifier = createFederationVerifier({
    crypto: nodeWebSecurityCrypto,
    hostId: 'node',
    now: Date.now,
    issuer: async () => ({ issuer: principal.issuer, jwks }),
    saveIssuer: async () => {},
    fetchJwks: async () => jwks,
    authority: async () => authority,
    hostKey: async () => cloud.publicKey,
    hostEnrollmentGeneration: async (id) => (id === 'node' ? 5 : 1),
    replay: { admit: async () => true },
    authorize: async () => true,
  });
  const frames: string[] = [];
  const links = new Map<string, ReturnType<typeof createCloudRelay>>();
  const dbs: DatabaseSync[] = [];
  const bind = (hostId: string, peerId: string, key: ReturnType<typeof keys>) => {
    const db = new DatabaseSync(':memory:');
    dbs.push(db);
    const storage = new CloudNetworkStorage({
      sql: {
        exec(query: string, ...args: SQLInputValue[]) {
          const rows = db.prepare(query).all(...args);
          return { toArray: () => rows };
        },
      },
      transactionSync: (fn: () => unknown) => fn(),
    } as unknown as ConstructorParameters<typeof CloudNetworkStorage>[0]);
    storage.write('roster', roster);
    storage.write('host-key', {
      publicKey: key.publicKey,
      privateKey: key.privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
    });
    const ports = {
      networkId: 'org',
      hostId,
      storage,
      async dispatch(r: Request) {
        const route = cloudRoute(r);
        if (!route || route.operation !== 'directory.discover') return new Response(null, { status: 403 });
        const proof = await verifier.verify({
          ...cloudProof(r, route),
          method: r.method,
          canonicalTarget: new URL(r.url).pathname,
          body: await r.text(),
        });
        if (proof?.via?.callingHostId !== 'cloud') return new Response(null, { status: 403 });
        return Response.json({ sessions: [{ sessionId: 'private-peer', name: 'Private' }] });
      },
    };
    const relay = createCloudRelay({
      ...ports,
      peerId,
      current: () => true,
      send(frame) {
        frames.push(JSON.stringify(frame));
        if (
          !forwardRelayTraffic(frame, 'org', hostId, (id, wire) => {
            void links.get(id)!.receive(wire);
            return true;
          })
        )
          throw new Error('Wire refused');
      },
    });
    links.set(hostId, relay);
    return createCloudFederationTransport({ ...ports, relay: () => relay });
  };
  try {
    const source = bind('cloud', 'node', cloud);
    bind('node', 'cloud', node);
    request.mockImplementation(source.request);
    const reply = await service.dispatch(
      target,
      'discover',
      { kind: 'sessions', workspaceId: 'space', groupIds: ['g' + '1'.repeat(64)] },
      'read',
    );
    expect(reply).toMatchObject({ status: 200, body: { sessions: [{ sessionId: 'private-peer' }] } });
    expect(frames.length).toBeGreaterThan(2);
    expect(frames.join('')).not.toMatch(/private-peer|coordinator|directory.discover|groupIds|x-po-identity-token/);
  } finally {
    for (const link of links.values()) link.close();
    for (const db of dbs) db.close();
  }
});

it('keeps an optional third discovery grant separate from the execution pair', async () => {
  const { service, device, consent, state } = fixture();
  const operations = ['directory.discover'];
  const directory = signEnvelope(
    device.privateKey,
    'po/grant/v1',
    {
      ...consent.grants[0]!.payload,
      grantId: 'discovery',
      operations,
    },
    nodeWebSecurityCrypto,
  );
  for (const manifest of state.manifests.values())
    manifest.packages[0]!.operations[0]!.names = [...manifest.packages[0]!.operations[0]!.names, ...operations];
  consent.grants.push(directory);
  expect(await service.accepts(consent)).toBe(true);
  expect((await service.candidates()).map((c) => c.grantId)).toEqual(['read', 'write']);
  expect((await service.dispatch(target, 'probe', {}, 'discovery')).status).toBe(403);
});

it('refuses a minted token with a malformed base64url payload segment', async () => {
  const { service, mint, request } = fixture();
  mint.mockResolvedValueOnce(Response.json('header.!!!not-base64url!!!.sig'));
  expect(await service.dispatch(target, 'probe', {}, 'read')).toEqual({ status: 403, body: null });
  expect(request).not.toHaveBeenCalled();
});

it('verifies valid base64url signatures and refuses malformed base64url signatures in CloudNetworkStorage', async () => {
  const db = new DatabaseSync(':memory:');
  try {
    const storage = new CloudNetworkStorage({
      sql: {
        exec(query: string, ...args: SQLInputValue[]) {
          const rows = db.prepare(query).all(...args);
          return { toArray: () => rows };
        },
      },
      transactionSync: (fn: () => unknown) => fn(),
    } as unknown as ConstructorParameters<typeof CloudNetworkStorage>[0]);
    const key = keys();
    const payload = new TextEncoder().encode('portable-base64url-check');
    const signature = key.sign(payload);
    expect(await storage.verifyBytes(key.jwk as JsonWebKey, payload, signature)).toBe(true);
    expect(await storage.verifyBytes(key.jwk as JsonWebKey, payload, '!!!invalid!!!')).toBe(false);
  } finally {
    db.close();
  }
});
