import { generateKeyPairSync, webcrypto } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import {
  signEnvelope as rawSignEnvelope,
  verifyEnvelope as rawVerifyEnvelope,
} from '../../src/services/federationEnvelope';
import { attestationBytes } from '../../src/types/bundleManifest';
import {
  FEDERATION_FRESHNESS,
  FEDERATION_TAGS,
  type FederationTag,
  type FederationValidity,
  type SignedFederationEnvelope,
} from '../../src/types/federation';
import { NodeTestWebSecurityCryptoLive } from './support/nodeCryptoBinding';

const signEnvelope = <T extends FederationValidity, Tag extends FederationTag>(
  key: Parameters<typeof rawSignEnvelope<T, Tag>>[0],
  tag: Tag,
  value: T,
) => rawSignEnvelope(key, tag, value, NodeTestWebSecurityCryptoLive);
const verifyEnvelope = <T extends FederationValidity>(
  key: string,
  expectedTag: FederationTag,
  envelope: SignedFederationEnvelope<T>,
  timestamp: number,
) => rawVerifyEnvelope(key, expectedTag, envelope, timestamp, NodeTestWebSecurityCryptoLive);

const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const spki = publicKey.export({ type: 'spki', format: 'der' }).toString('base64url');
const now = 1_800_000_000_000;
const payload = { issuedAt: now, expiresAt: now + 60_000, destinationHostId: 'hub-a', nonce: 'one-use' };

describe('federation envelope proofs', () => {
  it.each(FEDERATION_TAGS)('round-trips %s and rejects changed fields and wrong domains', (tag) => {
    const envelope = signEnvelope(privateKey, tag, payload);
    expect(verifyEnvelope(spki, tag, envelope, now)).toBe(true);
    expect(verifyEnvelope(spki, tag, { ...envelope, payload: { ...payload, nonce: 'changed' } }, now)).toBe(false);
    const otherTag = tag === 'po/request/v1' ? 'po/grant/v1' : 'po/request/v1';
    expect(verifyEnvelope(spki, otherTag, envelope, now)).toBe(false);
    expect(verifyEnvelope(spki, otherTag, { ...envelope, tag: otherTag }, now)).toBe(false);
  });

  it('rejects a tampered C7 web plugin fingerprint', () => {
    const manifest = {
      ...payload,
      hostId: 'host-a',
      networkId: 'network-a',
      packages: [],
      templates: [],
      webPlugins: [{ packageName: '@example/app', pluginId: 'app', fingerprint: 'a'.repeat(64) }],
    };
    const envelope = signEnvelope(privateKey, 'po/capabilities/v1', manifest);
    expect(verifyEnvelope(spki, envelope.tag, envelope, now)).toBe(true);
    expect(
      verifyEnvelope(
        spki,
        envelope.tag,
        {
          ...envelope,
          payload: { ...manifest, webPlugins: [{ ...manifest.webPlugins[0], fingerprint: 'b'.repeat(64) }] },
        },
        now,
      ),
    ).toBe(false);
  });

  it('uses ordered attestation fields verifiable by WebCrypto', async () => {
    const envelope = signEnvelope(privateKey, 'po/request/v1', payload);
    const key = await webcrypto.subtle.importKey(
      'spki',
      publicKey.export({ type: 'spki', format: 'der' }),
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['verify'],
    );
    const fields = [
      'destinationHostId',
      '"hub-a"',
      'expiresAt',
      String(payload.expiresAt),
      'issuedAt',
      String(now),
      'nonce',
      '"one-use"',
    ];
    expect(
      await webcrypto.subtle.verify(
        { name: 'ECDSA', hash: 'SHA-256' },
        key,
        Buffer.from(envelope.signature, 'base64url'),
        attestationBytes(envelope.tag, fields),
      ),
    ).toBe(true);
  });

  it('canonicalizes nested objects, preserves arrays and signs added fields', () => {
    const envelope = signEnvelope(privateKey, 'po/grant/v1', {
      ...payload,
      nested: { b: 2, a: 1 },
      operations: ['read', 'write'],
    });
    expect(
      verifyEnvelope(
        spki,
        envelope.tag,
        { ...envelope, payload: { operations: ['read', 'write'], nested: { a: 1, b: 2 }, ...payload } },
        now,
      ),
    ).toBe(true);
    expect(
      verifyEnvelope(
        spki,
        envelope.tag,
        { ...envelope, payload: { ...envelope.payload, operations: ['write', 'read'] } },
        now,
      ),
    ).toBe(false);
    expect(
      verifyEnvelope(spki, envelope.tag, { ...envelope, payload: { ...envelope.payload, extra: true } }, now),
    ).toBe(false);
  });

  it('rejects expired proofs, including a still-unexpired proof at exp minus 10 seconds', () => {
    const envelope = signEnvelope(privateKey, 'po/request/v1', payload);
    expect(verifyEnvelope(spki, envelope.tag, envelope, payload.expiresAt - 30_000)).toBe(false);
    expect(verifyEnvelope(spki, envelope.tag, envelope, payload.expiresAt - 10_000)).toBe(false);
    expect(verifyEnvelope(spki, envelope.tag, envelope, payload.expiresAt)).toBe(false);
    expect(verifyEnvelope(spki, envelope.tag, envelope, payload.expiresAt + 1)).toBe(false);
  });

  it.each(['po/request/v1', 'po/host-request/v1', 'po/grant/v1', 'po/capabilities/v1'] as const)(
    'enforces the strict deadline minus/at/plus one millisecond for %s',
    (tag) => {
      const envelope = signEnvelope(privateKey, tag, payload);
      const deadline = payload.expiresAt - FEDERATION_FRESHNESS.clockSkew;
      expect(verifyEnvelope(spki, tag, envelope, deadline - 1)).toBe(true);
      expect(verifyEnvelope(spki, tag, envelope, deadline)).toBe(false);
      expect(verifyEnvelope(spki, tag, envelope, deadline + 1)).toBe(false);
    },
  );

  it('accepts exactly 30 seconds of future issue skew, but not more', () => {
    const envelope = signEnvelope(privateKey, 'po/request/v1', {
      ...payload,
      issuedAt: now + 30_000,
      expiresAt: now + 90_000,
    });
    expect(verifyEnvelope(spki, envelope.tag, envelope, now)).toBe(true);
    expect(verifyEnvelope(spki, envelope.tag, envelope, now - 1)).toBe(false);
  });

  it.each([
    ['po/request/v1', FEDERATION_FRESHNESS.envelope],
    ['po/host-request/v1', FEDERATION_FRESHNESS.envelope],
    ['po/grant/v1', FEDERATION_FRESHNESS.grant],
    ['po/capabilities/v1', FEDERATION_FRESHNESS.manifest],
  ] as const)('enforces the maximum lifetime for %s', (tag, maximum) => {
    const envelope = signEnvelope(privateKey, tag, { ...payload, expiresAt: now + maximum });
    expect(verifyEnvelope(spki, tag, envelope, now)).toBe(true);
    const tooLong = signEnvelope(privateKey, tag, { ...payload, expiresAt: now + maximum + 1 });
    expect(verifyEnvelope(spki, tag, tooLong, now)).toBe(false);
  });

  it('enforces grant not-before without early skew leeway', () => {
    const envelope = signEnvelope(privateKey, 'po/grant/v1', { ...payload, notBefore: now + 1 });
    expect(verifyEnvelope(spki, envelope.tag, envelope, now)).toBe(false);
    expect(verifyEnvelope(spki, envelope.tag, envelope, now + 1)).toBe(true);
  });

  it('fails closed on bad keys, signatures, times and non-JSON payloads', () => {
    const envelope = signEnvelope(privateKey, 'po/request/v1', payload);
    expect(verifyEnvelope('invalid', envelope.tag, envelope, now)).toBe(false);
    expect(verifyEnvelope(spki, envelope.tag, { ...envelope, signature: 'invalid' }, now)).toBe(false);
    expect(verifyEnvelope(spki, envelope.tag, envelope, Number.NaN)).toBe(false);
    for (const expiresAt of [now, now - 1, Infinity, Number.NaN, now + 0.5]) {
      if (Number.isFinite(expiresAt)) {
        const proof = signEnvelope(privateKey, envelope.tag, { ...payload, expiresAt });
        expect(verifyEnvelope(spki, proof.tag, proof, now)).toBe(false);
      } else {
        expect(() => signEnvelope(privateKey, envelope.tag, { ...payload, expiresAt })).toThrow();
      }
    }
    expect(() => signEnvelope(privateKey, envelope.tag, { ...payload, extra: undefined })).toThrow();
    const wrongKey = generateKeyPairSync('ec', { namedCurve: 'secp384r1' });
    expect(() => signEnvelope(wrongKey.privateKey, envelope.tag, payload)).toThrow('P-256');
  });
});
