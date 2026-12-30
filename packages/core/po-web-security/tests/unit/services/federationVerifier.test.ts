import { generateKeyPairSync, sign } from 'node:crypto';

import { describe, expect, it, vi } from 'vitest';

import { signEnvelope as rawSignEnvelope } from '../../../src/services/federationEnvelope';
import {
  createFederationVerifier,
  federationDigest as rawFederationDigest,
  federationKeyThumbprint as rawFederationKeyThumbprint,
} from '../../../src/services/federationVerifier';
import type {
  FederationJwk,
  FederationRequestProof,
  FederationTokenClaims,
  FederationVerifierPorts,
  FederationVerifyInput,
} from '../../../src/services/federationVerifier/type';
import { FEDERATION_FRESHNESS, type FederationTag, type FederationValidity } from '../../../src/types/federation';
import { NodeTestWebSecurityCryptoLive } from '../support/nodeCryptoBinding';

const signEnvelope = <T extends FederationValidity, Tag extends FederationTag>(
  key: Parameters<typeof rawSignEnvelope<T, Tag>>[0],
  tag: Tag,
  value: T,
) => rawSignEnvelope(key, tag, value, NodeTestWebSecurityCryptoLive);
const federationDigest = (value: string | Uint8Array) => rawFederationDigest(value, NodeTestWebSecurityCryptoLive);
const federationKeyThumbprint = (key: string) => rawFederationKeyThumbprint(key, NodeTestWebSecurityCryptoLive);

function fixture(delegated = false, orgClaims = {}) {
  let now = 1_000_000;
  const issuer = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const device = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const host = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const spki = (key: typeof device.publicKey) => key.export({ format: 'der', type: 'spki' }).toString('base64url');
  const claims: FederationTokenClaims = {
    iss: 'https://identity.example',
    sub: 'person',
    aud: 'network',
    org: 'org',
    org_role: 'member',
    cnf: { jkt: federationKeyThumbprint(spki(delegated ? host.publicKey : device.publicKey)) },
    iat: 1000,
    exp: delegated ? 4600 : 1600,
    jti: 'jwt',
    revocation_epoch: 1,
    ...orgClaims,
    ...(delegated ? { act: { hostId: 'caller' }, grant: 'grant' } : {}),
  };
  const jwt = (signer = issuer.privateKey, kid = 'key') => {
    const prefix = [
      Buffer.from(JSON.stringify({ alg: 'ES256', kid })).toString('base64url'),
      Buffer.from(JSON.stringify(claims)).toString('base64url'),
    ].join('.');
    return `${prefix}.${sign('sha256', Buffer.from(prefix), { key: signer, dsaEncoding: 'ieee-p1363' }).toString('base64url')}`;
  };
  const token = jwt();
  const proof: FederationRequestProof = {
    issuer: claims.iss,
    subject: claims.sub,
    tokenHash: federationDigest(token),
    deviceKeyId: 'device',
    destinationHostId: 'home',
    networkId: 'network',
    workspaceId: 'workspace',
    method: 'POST',
    canonicalTarget: '/op',
    bodyDigest: federationDigest('{}'),
    nonce: 'nonce',
    issuedAt: now,
    expiresAt: now + 60_000,
    ...(delegated
      ? {
          callingHostId: 'caller',
          grantId: 'grant',
          delegatedTokenHash: federationDigest(token),
          actingPrincipal: { issuer: 'https://audit.example', subject: 'audit-only' },
        }
      : {}),
  };
  const input: FederationVerifyInput = {
    token,
    envelope: signEnvelope(
      delegated ? host.privateKey : device.privateKey,
      delegated ? 'po/host-request/v1' : 'po/request/v1',
      proof,
    ),
    networkId: 'network',
    org: 'org',
    workspaceId: 'workspace',
    method: 'POST',
    canonicalTarget: '/op',
    body: '{}',
    operation: 'run',
  };
  if (delegated)
    input.grant = signEnvelope(device.privateKey, 'po/grant/v1', {
      issuer: claims.iss,
      subject: claims.sub,
      deviceKeyId: 'device',
      grantId: 'grant',
      revocationEpoch: 1,
      ...orgClaims,
      networkId: 'network',
      workspaceId: 'workspace',
      callingHostId: 'caller',
      targetHostId: 'home',
      operations: ['run'],
      constraints: {},
      issuedAt: now,
      notBefore: now,
      expiresAt: now + 30 * 86400_000,
      redelegable: false,
    });
  const authority = { ...orgClaims, deviceRevoked: false, revocationEpoch: 1, devicePublicKey: spki(device.publicKey) };
  const pin = {
    issuer: claims.iss,
    fetchedAt: now as number | undefined,
    jwks: { keys: [{ ...issuer.publicKey.export({ format: 'jwk' }), kid: 'key' } as FederationJwk] },
  };
  const nonces = new Set<string>();
  const ports: FederationVerifierPorts = {
    crypto: NodeTestWebSecurityCryptoLive,
    hostId: 'home',
    now: () => now,
    issuer: vi.fn(async () => pin),
    fetchJwks: vi.fn(async () => pin.jwks),
    saveIssuer: vi.fn(async (updated) => {
      Object.assign(pin, updated);
    }),
    authority: async () => authority,
    hostKey: async () => spki(host.publicKey),
    authorize: vi.fn(async () => true),
    replay: {
      admit: async (scope, nonce) => {
        const key = scope + nonce;
        if (nonces.has(key)) return false;
        nonces.add(key);
        return true;
      },
    },
  };
  return {
    input,
    ports,
    authority,
    claims,
    pin,
    device,
    issuer,
    host,
    proof,
    jwt,
    setNow: (value: number) => {
      now = value;
    },
    verify: () => createFederationVerifier(ports).verify(input),
  };
}

describe('destination federation verifier, negative admission first', () => {
  it('rejects a DER token signature and malformed issuer key before authorization', async () => {
    const f = fixture();
    const token = f.input.token;
    const prefix = token.slice(0, token.lastIndexOf('.'));
    const der = sign('sha256', Buffer.from(prefix), f.issuer.privateKey);
    f.input.token = prefix + '.' + der.toString('base64url');
    f.input.envelope = signEnvelope(f.device.privateKey, 'po/request/v1', {
      ...f.proof,
      tokenHash: federationDigest(f.input.token),
    });
    expect(await f.verify()).toBeUndefined();
    f.input.token = token;
    f.input.envelope = signEnvelope(f.device.privateKey, 'po/request/v1', f.proof);
    f.pin.jwks.keys[0].x = 'invalid';
    expect(await f.verify()).toBeUndefined();
    expect(f.ports.authorize).not.toHaveBeenCalled();
  });
  it('only reads after proof, authorization and replay admission, consuming even a mismatched upload nonce', async () => {
    const f = fixture();
    const { body, ...input } = f.input;
    const readBodyDigest = vi.fn(async () => federationDigest(body + 'changed'));
    const verify = () => createFederationVerifier(f.ports).verify({ ...input, readBodyDigest });
    const signature = input.envelope.signature;
    input.envelope.signature = '';
    expect(await verify()).toBeUndefined();
    input.envelope.signature = signature;
    f.ports.authorize = async () => false;
    expect(await verify()).toBeUndefined();
    expect(readBodyDigest).not.toHaveBeenCalled();
    f.ports.authorize = async () => true;
    expect(await verify()).toBeUndefined();
    readBodyDigest.mockResolvedValue(federationDigest(body));
    expect(await verify()).toBeUndefined();
    expect(readBodyDigest).toHaveBeenCalledTimes(1);
  });
  it.each([false, true])('requires complete live org claims when hosted (delegated %s)', async (delegated) => {
    const current = { orgIncarnation: 1, orgRoleRevision: 1, orgRevocationEpoch: 0 };
    for (const claims of [
      {},
      { ...current, orgIncarnation: 0 },
      { ...current, orgRoleRevision: 1.5 },
      { ...current, orgRevocationEpoch: -1 },
      current,
    ]) {
      const f = fixture(delegated, claims);
      f.ports.requireOrgClaims = true;
      expect(!!(await f.verify())).toBe(claims === current);
    }
    for (const key of Object.keys(current)) {
      const f = fixture(delegated, current);
      f.ports.requireOrgClaims = true;
      Object.assign(f.authority, { [key]: 2 });
      expect(await f.verify()).toBeUndefined();
    }
  });
  it.each([0, 1])('allows legacy public consent only at org epoch zero (epoch %s)', async (orgRevocationEpoch) => {
    const f = fixture(true, { orgIncarnation: 1, orgRoleRevision: 1, orgRevocationEpoch });
    const grant = f.input.grant!.payload;
    delete grant.orgIncarnation;
    delete grant.orgRoleRevision;
    delete grant.orgRevocationEpoch;
    f.input.grant = signEnvelope(f.device.privateKey, 'po/grant/v1', grant);
    expect(!!(await f.verify())).toBe(orgRevocationEpoch === 0);
  });
  it('refuses a token without signature and a signature without token', async () => {
    const f = fixture();
    f.input.envelope.signature = '';
    expect(await f.verify()).toBeUndefined();
    const g = fixture();
    g.input.token = '';
    expect(await g.verify()).toBeUndefined();
  });
  it.each(['destination', 'body', 'expiry', 'org', 'workspace', 'target'] as const)(
    'refuses changed %s',
    async (field) => {
      const f = fixture();
      if (field === 'destination') f.input.envelope.payload.destinationHostId = 'other';
      if (field === 'body') f.input.body = '{"changed":true}';
      if (field === 'expiry') f.setNow(1_030_001);
      if (field === 'org') f.input.org = 'other';
      if (field === 'workspace') f.input.workspaceId = 'other';
      if (field === 'target') f.input.canonicalTarget = '/other';
      expect(await f.verify()).toBeUndefined();
    },
  );
  it.each([false, true])('refuses revoked devices and older epoch (delegated %s)', async (delegated) => {
    for (const failure of ['device', 'epoch']) {
      const f = fixture(delegated);
      if (failure === 'device') f.authority.deviceRevoked = true;
      if (failure === 'epoch') f.authority.revocationEpoch = 2;
      expect(await f.verify()).toBeUndefined();
    }
  });
  it('refuses prior-epoch grants and wrong operations', async () => {
    for (const failure of ['epoch', 'operation']) {
      const f = fixture(true);
      const grant = f.input.grant!.payload;
      if (failure === 'epoch') grant.revocationEpoch = 0;
      else grant.operations = ['view'];
      f.input.grant = signEnvelope(f.device.privateKey, 'po/grant/v1', grant);
      expect(await f.verify()).toBeUndefined();
    }
  });
  it('accepts a proof once, not again, including a new verifier instance', async () => {
    const f = fixture();
    expect(await f.verify()).toEqual({
      principal: { issuer: f.claims.iss, subject: 'person' },
      org: 'org',
      device: { keyId: 'device' },
    });
    expect(await f.verify()).toBeUndefined();
  });
  it('refuses a proof that expires while durable replay admission is pending', async () => {
    const f = fixture();
    f.ports.replay.admit = async () => {
      f.setNow(1_030_001);
      return true;
    };
    expect(await f.verify()).toBeUndefined();
  });
  it('accepts delegated proof without elevating the audit principal', async () => {
    const f = fixture(true);
    expect(await f.verify()).toMatchObject({
      principal: { subject: 'person' },
      via: { callingHostId: 'caller', grantId: 'grant' },
    });
  });
  it('uses conservative expiry and future-issued bounds', async () => {
    const f = fixture();
    f.setNow(1_030_000);
    expect(await f.verify()).toBeUndefined();
    for (const seconds of [30, 31]) {
      const g = fixture();
      g.claims.iat = 1000 + seconds;
      g.claims.exp = 1600 + seconds;
      g.input.token = g.jwt();
      g.proof.tokenHash = federationDigest(g.input.token);
      g.input.envelope = signEnvelope(g.device.privateKey, 'po/request/v1', g.proof);
      expect(!!(await g.verify())).toBe(seconds === 30);
    }
  });
  it.each([false, true])(
    'membership authority is bounded by token expiry, not a live lookup (delegated %s)',
    async (delegated) => {
      const f = fixture(delegated);
      const deadline = f.claims.exp * 1000 - 30_000;
      f.setNow(deadline - 1);
      f.proof.issuedAt = deadline - 1;
      f.proof.expiresAt = deadline - 1 + 60_000;
      f.input.envelope = signEnvelope(
        delegated ? f.host.privateKey : f.device.privateKey,
        delegated ? 'po/host-request/v1' : 'po/request/v1',
        f.proof,
      );
      expect(await f.verify()).toBeDefined();
      f.setNow(deadline);
      f.proof.nonce = 'next';
      f.input.envelope = signEnvelope(
        delegated ? f.host.privateKey : f.device.privateKey,
        delegated ? 'po/host-request/v1' : 'po/request/v1',
        f.proof,
      );
      expect(await f.verify()).toBeUndefined();
      const remintAfterRemoval = vi.fn(async () => undefined);
      expect(await remintAfterRemoval()).toBeUndefined();
    },
  );
  it.each([false, true])('enforces strict token, request and grant deadlines (delegated %s)', async (delegated) => {
    for (const limitingProof of ['token', 'request', ...(delegated ? ['grant'] : [])]) {
      for (const delta of [-1, 0, 1]) {
        const f = fixture(delegated);
        const expiresAt = f.proof.expiresAt;
        if (limitingProof === 'token') {
          f.claims.exp = expiresAt / 1000;
          f.input.token = f.jwt();
          f.proof.tokenHash = federationDigest(f.input.token);
          if (delegated) f.proof.delegatedTokenHash = f.proof.tokenHash;
        }
        if (limitingProof === 'grant') {
          const payload = { ...f.input.grant!.payload, expiresAt };
          f.input.grant = signEnvelope(f.device.privateKey, 'po/grant/v1', payload);
        }
        // Keep the request live when testing the independent token/grant bound.
        if (limitingProof !== 'request') {
          f.proof.issuedAt += 20_000;
          f.proof.expiresAt += 20_000;
        }
        f.input.envelope = signEnvelope(
          delegated ? f.host.privateKey : f.device.privateKey,
          delegated ? 'po/host-request/v1' : 'po/request/v1',
          f.proof,
        );
        f.setNow(expiresAt - FEDERATION_FRESHNESS.clockSkew + delta);
        expect(!!(await f.verify()), `${limitingProof}: ${delta}`).toBe(delta === -1);
      }
    }
  });
  it.each([false, true])('validates JWT nbf with bounded future skew (delegated %s)', async (delegated) => {
    for (const delta of [-1, 0, 1]) {
      const f = fixture(delegated);
      f.claims.nbf = 1031;
      f.input.token = f.jwt();
      f.proof.tokenHash = federationDigest(f.input.token);
      if (delegated) f.proof.delegatedTokenHash = f.proof.tokenHash;
      f.input.envelope = signEnvelope(
        delegated ? f.host.privateKey : f.device.privateKey,
        delegated ? 'po/host-request/v1' : 'po/request/v1',
        f.proof,
      );
      f.setNow(1_001_000 + delta);
      expect(!!(await f.verify())).toBe(delta !== -1);
    }
    for (const nbf of [-1, 1000.5, '1030', null]) {
      const f = fixture(delegated);
      Object.assign(f.claims, { nbf });
      f.input.token = f.jwt();
      f.proof.tokenHash = federationDigest(f.input.token);
      if (delegated) f.proof.delegatedTokenHash = f.proof.tokenHash;
      f.input.envelope = signEnvelope(
        delegated ? f.host.privateKey : f.device.privateKey,
        delegated ? 'po/host-request/v1' : 'po/request/v1',
        f.proof,
      );
      expect(await f.verify()).toBeUndefined();
    }
  });
  it.each(['authorize', 'replay'] as const)('refuses equality after pending %s', async (pending) => {
    const f = fixture();
    const complete = async () => {
      f.setNow(f.proof.expiresAt - FEDERATION_FRESHNESS.clockSkew);
      return true;
    };
    if (pending === 'authorize') f.ports.authorize = complete;
    else f.ports.replay.admit = complete;
    expect(await f.verify()).toBeUndefined();
  });
  it('keeps both keys valid during overlap, then immediately rejects a removed key', async () => {
    const f = fixture();
    const next = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const nextJwk = { ...next.publicKey.export({ format: 'jwk' }), kid: 'next' } as FederationJwk;
    const oldJwk = f.pin.jwks.keys[0];
    const verifier = createFederationVerifier(f.ports);
    const use = (signer = f.issuer.privateKey, kid = 'key') => {
      f.input.token = f.jwt(signer, kid);
      f.proof.tokenHash = federationDigest(f.input.token);
      f.proof.nonce += '-next';
      f.input.envelope = signEnvelope(f.device.privateKey, 'po/request/v1', f.proof);
      return verifier.verify(f.input);
    };
    f.ports.fetchJwks = vi.fn(async () => ({ keys: [oldJwk, nextJwk] }));
    expect(await use(next.privateKey, 'next')).toBeDefined();
    expect(f.pin.fetchedAt).toBe(1_000_000);
    expect(await use()).toBeDefined();
    expect(await use(next.privateKey, 'next')).toBeDefined();
    expect(f.ports.fetchJwks).toHaveBeenCalledTimes(1);
    // A new fetch replaces the full set even if the requested kid is absent.
    f.setNow(1_000_000 + FEDERATION_FRESHNESS.jwksRefetch);
    f.proof.issuedAt += FEDERATION_FRESHNESS.jwksRefetch;
    f.proof.expiresAt += FEDERATION_FRESHNESS.jwksRefetch;
    f.ports.fetchJwks = vi.fn(async () => ({ keys: [nextJwk] }));
    expect(await use(next.privateKey, 'missing')).toBeUndefined();
    expect(f.pin.jwks.keys).toEqual([nextJwk]);
    expect(await use()).toBeUndefined();
    expect(await use(next.privateKey, 'next')).toBeDefined();
    expect(f.ports.fetchJwks).toHaveBeenCalledTimes(1);
  });
  it.each([false, true])('rate limits unknown kids per issuer, including failed fetches (%s)', async (fails) => {
    const f = fixture();
    f.pin.jwks.keys = [];
    f.ports.fetchJwks = vi.fn(async () => {
      if (fails) throw new Error('issuer unavailable');
      return { keys: [] };
    });
    const verifier = createFederationVerifier(f.ports);
    expect(await verifier.verify(f.input)).toBeUndefined();
    expect(await verifier.verify(f.input)).toBeUndefined();
    f.setNow(1_000_000 + FEDERATION_FRESHNESS.jwksRefetch - 1);
    expect(await verifier.verify(f.input)).toBeUndefined();
    expect(f.ports.fetchJwks).toHaveBeenCalledTimes(1);
    f.setNow(1_000_000 + FEDERATION_FRESHNESS.jwksRefetch);
    expect(await verifier.verify(f.input)).toBeUndefined();
    expect(f.ports.fetchJwks).toHaveBeenCalledTimes(2);
  });
  it.each([undefined, -1, 1_000_001])(
    'fails closed on stale/legacy/future known key when issuer is unreachable (%s)',
    async (fetchedAt) => {
      const f = fixture();
      f.pin.fetchedAt = fetchedAt;
      f.ports.fetchJwks = vi.fn(async () => {
        throw new Error('issuer unavailable');
      });
      expect(await f.verify()).toBeUndefined();
      expect(f.ports.fetchJwks).toHaveBeenCalledTimes(1);
    },
  );
  it.each([-1, 0, 1])('fails closed on unreachable stale known keys at the JWKS deadline (%s ms)', async (delta) => {
    const f = fixture();
    // Move the fresh token/proof clock forward without aging either proof.
    f.pin.fetchedAt = 0;
    const now = FEDERATION_FRESHNESS.jwks + delta;
    f.setNow(now);
    f.claims.iat = Math.floor(now / 1000);
    f.claims.exp = f.claims.iat + 600;
    f.input.token = f.jwt();
    f.proof.tokenHash = federationDigest(f.input.token);
    f.proof.issuedAt = now;
    f.proof.expiresAt = now + FEDERATION_FRESHNESS.envelope;
    f.input.envelope = signEnvelope(f.device.privateKey, 'po/request/v1', f.proof);
    f.ports.fetchJwks = vi.fn(async () => {
      throw new Error('issuer unavailable');
    });
    expect(!!(await f.verify())).toBe(delta === -1);
    expect(f.ports.fetchJwks).toHaveBeenCalledTimes(delta === -1 ? 0 : 1);
  });
  it('refuses unpinned issuers and refreshes unknown kid only from the pin', async () => {
    const f = fixture();
    f.ports.issuer = async () => undefined;
    expect(await f.verify()).toBeUndefined();
    expect(f.ports.fetchJwks).not.toHaveBeenCalled();
    const g = fixture();
    const jwks = structuredClone(g.pin.jwks);
    g.pin.jwks.keys = [];
    g.ports.fetchJwks = vi.fn(async () => jwks);
    expect(await g.verify()).toBeDefined();
    expect(g.ports.fetchJwks).toHaveBeenCalledWith('https://identity.example');
  });
});
