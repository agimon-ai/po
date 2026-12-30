import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { nodeWebSecurityCrypto } from '@agimon-ai/po-host-node';
import {
  signEnvelope,
  federationKeyThumbprint,
  type FederationVerifyInput,
  type FederationIssuerPin,
} from '@agimon-ai/po-web-security/deviceProof';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestHarness, type TestHarness } from 'wrangler';

import { VIRTUAL_WORKER_ALIASES } from '../edgeBuild';

const root = mkdtempSync(join(tmpdir(), 'po-federation-'));
const issuer = 'https://identity.example';
const identity = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const jwk = identity.publicKey.export({ format: 'jwk' });
const device = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const digest = (text: string) => createHash('sha256').update(text).digest('base64url');
let server: TestHarness;

function attempt(now = 1_000_000): {
  url: string;
  body: string;
  staged?: boolean;
  length?: string;
  now: number;
  input: Omit<FederationVerifyInput, 'method' | 'canonicalTarget' | 'body'>;
  pin: FederationIssuerPin;
  devicePublicKey: string;
  hostPublicKey?: string;
} {
  const claims = {
    iss: issuer,
    sub: 'person',
    aud: 'network',
    org: 'org',
    org_role: 'member',
    cnf: {
      jkt: federationKeyThumbprint(
        device.publicKey.export({ type: 'spki', format: 'der' }).toString('base64url'),
        nodeWebSecurityCrypto,
      ),
    },
    iat: now / 1000,
    exp: now / 1000 + 600,
    jti: crypto.randomUUID(),
    revocation_epoch: 2,
  };
  const header = Buffer.from(JSON.stringify({ alg: 'ES256', kid: 'issuer-key' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
  const unsigned = `${header}.${payload}`;
  const token = `${unsigned}.${sign('sha256', Buffer.from(unsigned), { key: identity.privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url')}`;
  const body = '{"operation":"list"}';
  const envelope = signEnvelope(
    device.privateKey,
    'po/request/v1',
    {
      issuer,
      subject: 'person',
      tokenHash: digest(token),
      deviceKeyId: 'phone',
      destinationHostId: 'destination',
      networkId: 'network',
      workspaceId: 'workspace',
      method: 'POST',
      canonicalTarget: '/api/test?view=all',
      bodyDigest: digest(body),
      nonce: crypto.randomUUID(),
      issuedAt: now,
      expiresAt: now + 60_000,
    },
    nodeWebSecurityCrypto,
  );
  return {
    url: 'https://cloud.example/api/test?view=all',
    body,
    now,
    input: { token, envelope, networkId: 'network', org: 'org', workspaceId: 'workspace', operation: 'list' },
    pin: {
      issuer,
      jwks: { keys: [{ kty: 'EC', crv: 'P-256', x: jwk.x!, y: jwk.y!, kid: 'issuer-key' }] },
      fetchedAt: now,
    },
    devicePublicKey: device.publicKey.export({ type: 'spki', format: 'der' }).toString('base64url'),
  };
}
function send(value: ReturnType<typeof attempt>) {
  return server.fetch('/', { method: 'POST', body: JSON.stringify(value) });
}
beforeAll(async () => {
  writeFileSync(
    join(root, 'wrangler.json'),
    JSON.stringify({
      name: 'po-federation-acceptance',
      main: resolve(import.meta.dirname, 'federation/worker.ts'),
      compatibility_date: '2026-10-01',
      compatibility_flags: ['nodejs_compat', 'no_nodejs_global_timers'],
      alias: VIRTUAL_WORKER_ALIASES,
      r2_buckets: [{ binding: 'STAGING', bucket_name: 'local-test' }],
      durable_objects: { bindings: [{ name: 'DESTINATION', class_name: 'Destination' }] },
      migrations: [{ tag: 'v1', new_sqlite_classes: ['Destination'] }],
    }),
  );
  server = createTestHarness({ root, workers: [{ configPath: 'wrangler.json' }] });
  await server.listen();
});
afterAll(async () => {
  await server?.close();
  rmSync(root, { recursive: true, force: true });
});

describe('Cloud verify-before-dispatch adapter in workerd', () => {
  it('stages only admitted uploads, rejecting bad lengths and cleaning up even on digest mismatch', async () => {
    const upload = () => ({ ...attempt(), staged: true, length: '20' });
    const invalid = upload();
    invalid.input.envelope.signature = '';
    for (const denied of [invalid, { ...upload(), length: '33554433' }, { ...upload(), length: '' }]) {
      const response = await send(denied);
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ puts: 0, remaining: 0 });
    }
    const partial = await send({ ...upload(), length: '21' });
    expect(partial.status).toBe(403);
    expect(await partial.json()).toEqual({ puts: 1, remaining: 0 });
    const changed = await send({ ...upload(), body: 'x'.repeat(20) });
    expect(changed.status).toBe(403);
    expect(await changed.json()).toEqual({ puts: 1, remaining: 0 });
    const valid = upload();
    const response = await send(valid);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ puts: 1, remaining: 0, body: valid.body });
    const replay = await send(valid);
    expect(replay.status).toBe(403);
    expect(await replay.json()).toEqual({ puts: 0, remaining: 0 });
  });
  it('returns exact JSON text and parsed data, refusing signed malformed or oversized JSON', async () => {
    const valid = attempt();
    expect(await (await send(valid)).json()).toMatchObject({ rawBody: valid.body, json: { operation: 'list' } });
    for (const body of ['{', JSON.stringify('a'.repeat(1024 * 1024))]) {
      const request = attempt();
      request.body = body;
      request.input.envelope = signEnvelope(
        device.privateKey,
        'po/request/v1',
        {
          ...request.input.envelope.payload,
          bodyDigest: digest(body),
        },
        nodeWebSecurityCrypto,
      );
      expect((await send(request)).status).toBe(403);
    }
  });
  it('refuses changed body, wrong destination, expired proof and plaintext before dispatch', async () => {
    const noToken = attempt();
    noToken.input.token = '';
    expect((await send(noToken)).status).toBe(403);
    const noSignature = attempt();
    noSignature.input.envelope.signature = '';
    expect((await send(noSignature)).status).toBe(403);
    const changed = attempt();
    changed.body = 'changed';
    expect((await send(changed)).status).toBe(403);
    const wrong = attempt();
    wrong.input.envelope = signEnvelope(
      device.privateKey,
      'po/request/v1',
      {
        ...wrong.input.envelope.payload,
        destinationHostId: 'other',
      },
      nodeWebSecurityCrypto,
    );
    expect((await send(wrong)).status).toBe(403);
    const expired = attempt();
    expired.now += 60_001;
    expect((await send(expired)).status).toBe(403);
    const plaintext = attempt();
    plaintext.url = plaintext.url.replace('https:', 'http:');
    expect((await send(plaintext)).status).toBe(403);
  });
  it('passes host and grant stamps from a verified delegated request', async () => {
    const request = attempt();
    const host = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    request.hostPublicKey = host.publicKey.export({ type: 'spki', format: 'der' }).toString('base64url');
    const claims = JSON.parse(Buffer.from(request.input.token.split('.')[1], 'base64url').toString()) as object;
    const payload = Buffer.from(
      JSON.stringify({
        ...claims,
        cnf: { jkt: federationKeyThumbprint(request.hostPublicKey, nodeWebSecurityCrypto) },
        act: { hostId: 'caller' },
        grant: 'grant',
      }),
    ).toString('base64url');
    const unsigned = `${request.input.token.split('.')[0]}.${payload}`;
    request.input.token = `${unsigned}.${sign('sha256', Buffer.from(unsigned), {
      key: identity.privateKey,
      dsaEncoding: 'ieee-p1363',
    }).toString('base64url')}`;
    request.input.grant = signEnvelope(
      device.privateKey,
      'po/grant/v1',
      {
        issuer,
        subject: 'person',
        grantId: 'grant',
        revocationEpoch: 2,
        deviceKeyId: 'phone',
        networkId: 'network',
        workspaceId: 'workspace',
        callingHostId: 'caller',
        targetHostId: 'destination',
        operations: ['list'],
        constraints: {},
        issuedAt: request.now,
        notBefore: request.now,
        expiresAt: request.now + 30 * 24 * 60 * 60_000,
        redelegable: false,
      },
      nodeWebSecurityCrypto,
    );
    request.input.envelope = signEnvelope(
      host.privateKey,
      'po/host-request/v1',
      {
        ...request.input.envelope.payload,
        tokenHash: digest(request.input.token),
        delegatedTokenHash: digest(request.input.token),
        callingHostId: 'caller',
        grantId: 'grant',
        actingPrincipal: { issuer, subject: 'audit-only' },
      },
      nodeWebSecurityCrypto,
    );
    const response = await send(request);
    expect(response.status, await response.clone().text()).toBe(200);
    expect(await response.json()).toMatchObject({
      caller: {
        principal: { issuer, subject: 'person' },
        org: 'org',
        device: { keyId: 'phone' },
        via: { callingHostId: 'caller', grantId: 'grant' },
      },
    });
  });
  it('purges expired nonces on the next admission, without evicting live proofs', async () => {
    const response = await send(attempt(2_000_000));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ nonces: 1 });
    const second = await send(attempt(2_000_000));
    expect(await second.json()).toMatchObject({ nonces: 2 });
    const afterExpiry = await send(attempt(2_061_000));
    expect(afterExpiry.status).toBe(200);
    expect(await afterExpiry.json()).toMatchObject({ nonces: 1 });
  });
  it('passes verified stamps and refuses replay after DO eviction and reconstruction', async () => {
    const request = attempt();
    const response = await send(request);
    expect(response.status, await response.clone().text()).toBe(200);
    const first = (await response.json()) as { instance: string; caller: unknown };
    expect(first.caller).toEqual({ principal: { issuer, subject: 'person' }, org: 'org', device: { keyId: 'phone' } });
    await server.getWorker().evictDurableObject('Destination', { name: 'destination' });
    expect((await send(request)).status).toBe(403);
    const fresh = await send(attempt());
    expect(fresh.status).toBe(200);
    expect(((await fresh.json()) as { instance: string }).instance).not.toBe(first.instance);
  });
});
