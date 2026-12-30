import { generateKeyPairSync, sign } from 'node:crypto';

import { BACKGROUND_CONTEXT } from '@agimon-ai/po-contract/context';
import { createTestPoDb, testNamespace } from '@agimon-ai/po-db/testing';
import { createFederationHomeAccess, type HubFederationPlatform } from '@agimon-ai/po-federation';
import migrationsSqlite from '@agimon-ai/po-federation/extensions/migrations.sqlite';
import modelsSqlite from '@agimon-ai/po-federation/extensions/models.sqlite';
import { createNodePlatform, NodeWebSecurityCryptoLive } from '@agimon-ai/po-host-node';
import {
  federationDigest as rawFederationDigest,
  federationKeyThumbprint as rawFederationKeyThumbprint,
  signEnvelope as rawSignEnvelope,
  type FederationJwk,
} from '@agimon-ai/po-web-security/deviceProof';
import { expect, it, vi } from 'vitest';

import { createDefaultHubFederation } from '../../../src/services/hubFederation';
import { hostCrypto } from '../hostCrypto';

const federationDigest = (value: Parameters<typeof rawFederationDigest>[0]) =>
  rawFederationDigest(value, NodeWebSecurityCryptoLive);
const federationKeyThumbprint = (spki: Parameters<typeof rawFederationKeyThumbprint>[0]) =>
  rawFederationKeyThumbprint(spki, NodeWebSecurityCryptoLive);
const signEnvelope = <
  T extends Parameters<typeof rawSignEnvelope>[2],
  Tag extends Parameters<typeof rawSignEnvelope>[1],
>(
  privateKey: Parameters<typeof rawSignEnvelope>[0],
  tag: Tag,
  payload: T,
) => rawSignEnvelope(privateKey, tag, payload, NodeWebSecurityCryptoLive);

it('admits only device-signed exact cross-person sessions and fences membership, replay and rollback', async () => {
  const now = 1_000_000;
  let clock = now;
  const sqlite = createNodePlatform().sqlite;
  const handle = await createTestPoDb(await sqlite.open(':memory:', BACKGROUND_CONTEXT));
  const authority = await testNamespace(handle, migrationsSqlite[0], { sqlite: modelsSqlite });
  const issuer = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const device = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const host = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const publicKey = device.publicKey.export({ type: 'spki', format: 'der' }).toString('base64url');
  const hostKey = host.publicKey.export({ type: 'spki', format: 'der' }).toString('base64url');
  const person = { issuer: 'https://issuer.example', subject: 'requester' };
  const owner = { ...person, subject: 'provider' };
  const member = { orgIncarnation: 1, orgRoleRevision: 1, orgRevocationEpoch: 0 };
  const jwks = { keys: [{ ...issuer.publicKey.export({ format: 'jwk' }), kid: 'key' } as FederationJwk] };
  const state = {
    hostId: 'home',
    publicKey,
    owner,
    ownerNetworkId: 'n',
    pins: [
      { person, deviceKeyId: 'device', source: 'qr' as const, pairingId: 'paired', publicKey, revocationEpoch: 0 },
    ],
    usedProofs: [],
    issuers: [{ issuer: person.issuer, jwks, fetchedAt: now }],
  };
  const sessions = {
    kind: 'session',
    name: 'work',
    brief: 'private',
    workspaceId: 'w',
    attemptId: 'one',
    placement: { mode: 'host', target: { networkId: 'n', hostId: 'home' } },
  };
  const constraints = {
    package: '@agimon-ai/po-network',
    sessionId: 'parent',
    parentGeneration: 3,
    providerSubject: owner.subject,
    attemptId: 'one',
    actionDigest: federationDigest(JSON.stringify(sessions)),
  };
  const operations = ['execution.probe', 'execution.admit', 'execution.read'];
  const grant = {
    ...person,
    ...member,
    grantId: 'g',
    deviceKeyId: 'device',
    networkId: 'n',
    workspaceId: 'w',
    callingHostId: 'caller',
    targetHostId: 'home',
    callingEnrollmentGeneration: 1,
    targetEnrollmentGeneration: 1,
    operations,
    constraints,
    issuedAt: now,
    notBefore: now,
    expiresAt: now + 3600000,
    redelegable: false as const,
  };
  const claims = {
    ...member,
    iss: person.issuer,
    sub: person.subject,
    aud: 'n',
    org: 'n',
    org_role: 'member',
    cnf: { jkt: federationKeyThumbprint(hostKey) },
    iat: now / 1000,
    exp: now / 1000 + 600,
    jti: 'token',
    act: { hostId: 'caller', enrollmentGeneration: 1 },
    grant: 'g',
    revocation_epoch: 0,
  };
  const prefix = [{ alg: 'ES256', kid: 'key' }, claims]
    .map((value) => Buffer.from(JSON.stringify(value)).toString('base64url'))
    .join('.');
  const token =
    prefix +
    '.' +
    sign('sha256', Buffer.from(prefix), { key: issuer.privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url');
  const request = (
    operation = 'admit',
    input: unknown = sessions,
    proof = grant,
    path = '/api/network/workspaces/w/execution/' + operation,
  ) => {
    const body = JSON.stringify({ sessionId: 'parent', parentGeneration: 3, input });
    const envelope = signEnvelope(host.privateKey, 'po/host-request/v1', {
      ...person,
      callingHostId: 'caller',
      grantId: 'g',
      actingPrincipal: person,
      delegatedTokenHash: federationDigest(token),
      tokenHash: federationDigest(token),
      deviceKeyId: 'device',
      destinationHostId: 'home',
      networkId: 'n',
      workspaceId: 'w',
      method: 'POST',
      canonicalTarget: path,
      bodyDigest: federationDigest(body),
      nonce: crypto.randomUUID(),
      issuedAt: now,
      expiresAt: now + 60000,
    });
    return new Request('https://home' + path, {
      method: 'POST',
      body,
      headers: {
        'x-po-identity-token': token,
        'x-po-federation-grant': JSON.stringify(signEnvelope(device.privateKey, 'po/grant/v1', proof)),
        'x-po-federation-envelope': JSON.stringify(envelope),
      },
    });
  };
  let enabled = false,
    joined = true,
    revoked = false;
  let generation = 1;
  let recheck: (() => Promise<boolean>) | undefined;
  let prepare: Parameters<NonNullable<HubFederationPlatform['network']>>[0]['prepareNetwork'];
  const execution = vi.fn<NonNullable<HubFederationPlatform['execution']>>(
    async (_request, _caller, _host, _workspace, consent) => {
      recheck = consent;
      return Response.json({ ok: true });
    },
  );
  const service = createDefaultHubFederation({
    hostCrypto,
    crypto: NodeWebSecurityCryptoLive,
    sqlite,
    databaseFile: ':memory:',
    openAuthority: async () => authority,
    now: () => clock,
    store: { read: () => state, save: () => true },
    publicKey: () => publicKey,
    attest: () => 'proof',
    fetch: async (url) =>
      Response.json(
        (typeof url === 'string' ? url : 'href' in url ? url.href : url.url).includes('device-key')
          ? {
              ...person,
              keyId: 'device',
              publicKey,
              revoked,
              trust: 'approved',
              organizationId: 'n',
              revocationEpoch: 0,
            }
          : [],
      ),
    resolve: async () => ({ operation: 'execution.admit', workspaceId: 'w' }),
    workspaceExists: async (w) => w === 'w',
    team: () => ({
      issuer: owner.issuer,
      org: 'n',
      size: 2,
      role: (subject) =>
        subject === owner.subject ? 'owner' : joined && subject === person.subject ? 'member' : undefined,
    }),
    crossPersonExecutionEnabled: () => enabled,
    execution,
    network: async (ports) => {
      prepare = ports.prepareNetwork;
      return {
        hostKey: () => hostKey,
        hostEnrollmentGeneration: (id) => (id === 'caller' ? generation : 1),
        roster: () => ({
          expiresAt: now + 120000,
          hosts: [
            { hostId: 'home', owner, enrollmentGeneration: 1 },
            { hostId: 'caller', owner: person, enrollmentGeneration: generation },
          ],
        }),
        request: async () => undefined,
        close: async () => {},
      };
    },
  });
  try {
    const access = await createFederationHomeAccess(authority);
    const status = async (r = request()) => (await service.requestNetwork(r))?.status;
    await access.share('w', person, ['run']);
    expect(await status()).toBe(403);
    await access.consent('w', person, 'caller', operations);
    expect(await status()).toBe(403);
    enabled = true;
    await access.share('w', person, ['view', 'edit']);
    expect(await status()).toBe(403);
    await access.share('w', person, ['run']);
    state.pins[0].pairingId = '';
    expect(await status()).toBe(403);
    state.pins[0].pairingId = 'paired';
    expect(await service.verify(request('admit', sessions, grant, '/api/package/other'))).toBeUndefined();
    expect(await status(request('admit', { ...sessions, brief: 'changed' }))).toBe(403);
    expect(
      await status(request('admit', sessions, { ...grant, constraints: { ...constraints, providerSubject: 'other' } })),
    ).toBe(403);
    expect(await status(request('read', 'other'))).toBe(403);
    expect(execution).not.toHaveBeenCalled();
    const original = request();
    const replay = original.clone();
    expect(await status(original)).toBe(200);
    expect(await status(replay)).toBe(403);
    expect(await recheck?.()).toBe(true);
    clock += 30000;
    expect(await recheck?.()).toBe(false);
    clock = now;
    joined = false;
    expect(await recheck?.()).toBe(false);
    joined = true;
    revoked = true;
    expect(await recheck?.()).toBe(false);
    revoked = false;
    generation++;
    expect(await recheck?.()).toBe(false);
    generation--;
    const deliver = await prepare?.(request());
    enabled = false;
    expect((await deliver?.(new AbortController().signal))?.status).toBe(403);
    expect(await recheck?.()).toBe(false);
    expect(await status(request('read', 'one'))).toBe(200);
    await access.consent('w', person, 'caller', []);
    expect(await recheck?.()).toBe(false);
    expect(await status(request('read', 'one'))).toBe(403);
  } finally {
    await service.close();
    await handle.close();
  }
});
