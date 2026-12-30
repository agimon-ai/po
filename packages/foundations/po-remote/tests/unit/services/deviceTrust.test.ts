import { generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto';

import { NodeWebSecurityCryptoLive } from '@agimon-ai/po-host-node';
import { attestationBytes } from '@agimon-ai/po-web-security';
import { describe, expect, it } from 'vitest';

import {
  DEVICE_AUTH_TAG,
  DEVICE_REGISTER_TAG,
  DEVICE_STEP_UP_TAG,
  HOST_CHANNEL_KEY_TAG,
} from '../../../src/exports/remoteContract';
import {
  createDeviceChallenges,
  deviceAuthChallenge,
  deviceAuthFields,
  deviceRegisterFields,
  deviceStepUpChallenge,
  deviceStepUpFields,
  hostChannelKeyFields,
  isP256PublicKey,
  verifyAuthentication as rawVerifyAuthentication,
  verifyRegistration as rawVerifyRegistration,
  verifyStepUp as rawVerifyStepUp,
} from '../../../src/services/deviceTrust';
import type { TrustedDeviceRecord } from '../../../src/types/remote';
import { hostCrypto } from '../hostCrypto';

const verifyRegistration = (input: Omit<Parameters<typeof rawVerifyRegistration>[0], 'webSecurityCrypto'>) =>
  rawVerifyRegistration({ ...input, webSecurityCrypto: NodeWebSecurityCryptoLive });
const verifyAuthentication = (input: Omit<Parameters<typeof rawVerifyAuthentication>[0], 'webSecurityCrypto'>) =>
  rawVerifyAuthentication({ ...input, webSecurityCrypto: NodeWebSecurityCryptoLive });
const verifyStepUp = (input: Omit<Parameters<typeof rawVerifyStepUp>[0], 'webSecurityCrypto'>) =>
  rawVerifyStepUp({ ...input, webSecurityCrypto: NodeWebSecurityCryptoLive });

const ORIGIN = 'https://access.example.com';
const HOST_KEY = 'host-channel-key';
const OTHER_HOST_KEY = 'next-tunnel-key';
const SESSION_DEVICE = 'a1b2c3d4e5f60718';

interface TestKey {
  spki: string;
  privateKey: KeyObject;
}

function p256Key(): TestKey {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  return { spki: publicKey.export({ format: 'der', type: 'spki' }).toString('base64url'), privateKey };
}

function signWith(key: TestKey, tag: string, fields: readonly string[]): string {
  return sign('sha256', attestationBytes(tag, fields), { key: key.privateKey, dsaEncoding: 'ieee-p1363' }).toString(
    'base64url',
  );
}

function nonce(): string {
  return randomBytes(32).toString('base64url');
}

function clock(start = 1_000) {
  let time = start;
  return { now: () => time, advance: (ms: number) => (time += ms) };
}

function trustedRecord(identity: TestKey, stepUp: TestKey): TrustedDeviceRecord {
  return {
    id: 'trusted-1',
    identityPublicKey: identity.spki,
    stepUpPublicKey: stepUp.spki,
    label: 'iPhone',
    platform: 'ios',
    createdAt: 1,
    lastSeenAt: 1,
  };
}

const CHANNELS = { session: 'session-key', protocol: 'protocol-key', http: 'http-key' };

describe('device trust messages', () => {
  it('builds fields in the documented order', () => {
    expect(hostChannelKeyFields(ORIGIN, HOST_KEY, 'nonce')).toEqual([ORIGIN, HOST_KEY, 'nonce']);
    expect(
      deviceRegisterFields({
        origin: ORIGIN,
        hostPublicKey: HOST_KEY,
        sessionDeviceId: SESSION_DEVICE,
        identityPublicKey: 'identity',
        stepUpPublicKey: 'step-up',
        platform: 'ios',
      }),
    ).toEqual([ORIGIN, HOST_KEY, SESSION_DEVICE, 'identity', 'step-up', 'ios']);
    expect(
      deviceAuthFields({
        origin: ORIGIN,
        challenge: 'challenge',
        hostPublicKey: HOST_KEY,
        trustedDeviceId: 'trusted-1',
        channels: CHANNELS,
      }),
    ).toEqual([ORIGIN, 'challenge', HOST_KEY, 'trusted-1', 'session-key', 'protocol-key', 'http-key']);
    expect(
      deviceStepUpFields({
        origin: ORIGIN,
        action: 'device.revoke',
        sessionDeviceId: SESSION_DEVICE,
        challengeId: 'id',
        challenge: 'challenge',
      }),
    ).toEqual([ORIGIN, 'device.revoke', SESSION_DEVICE, 'id', 'challenge']);
  });

  it('accepts only P-256 SPKI keys', () => {
    expect(isP256PublicKey(hostCrypto, p256Key().spki)).toBe(true);
    const ed25519 = generateKeyPairSync('ed25519').publicKey.export({ format: 'der', type: 'spki' });
    expect(isP256PublicKey(hostCrypto, ed25519.toString('base64url'))).toBe(false);
    const p384 = generateKeyPairSync('ec', { namedCurve: 'secp384r1' }).publicKey.export({
      format: 'der',
      type: 'spki',
    });
    expect(isP256PublicKey(hostCrypto, p384.toString('base64url'))).toBe(false);
    expect(isP256PublicKey(hostCrypto, 'not-a-key')).toBe(false);
    expect(isP256PublicKey(hostCrypto, undefined)).toBe(false);
  });
});

describe('device registration', () => {
  const identity = p256Key();
  const stepUp = p256Key();
  const fields = deviceRegisterFields({
    origin: ORIGIN,
    hostPublicKey: HOST_KEY,
    sessionDeviceId: SESSION_DEVICE,
    identityPublicKey: identity.spki,
    stepUpPublicKey: stepUp.spki,
    platform: 'ios',
  });
  const body = {
    identityPublicKey: identity.spki,
    stepUpPublicKey: stepUp.spki,
    label: 'iPhone\nfake line',
    platform: 'ios',
    identityProof: signWith(identity, DEVICE_REGISTER_TAG, fields),
    stepUpProof: signWith(stepUp, DEVICE_REGISTER_TAG, fields),
  };
  const input = {
    hostCrypto,
    origin: ORIGIN,
    hostPublicKey: HOST_KEY,
    sessionDeviceId: SESSION_DEVICE,
    trust: { kind: 'pairing' } as const,
    body,
  };

  it('accepts both proofs from a pairing session and cleans the label', () => {
    expect(verifyRegistration(input)).toEqual({
      ok: true,
      identityPublicKey: identity.spki,
      stepUpPublicKey: stepUp.spki,
      label: 'iPhone fake line',
      platform: 'ios',
    });
  });

  it('refuses any session that is not a QR pairing session', () => {
    expect(verifyRegistration({ ...input, trust: { kind: 'passkey' } })).toEqual({ ok: false, reason: 'not-pairing' });
    expect(verifyRegistration({ ...input, trust: { kind: 'device-key', trustedDeviceId: 'x' } })).toEqual({
      ok: false,
      reason: 'not-pairing',
    });
    expect(verifyRegistration({ ...input, trust: undefined })).toEqual({ ok: false, reason: 'not-pairing' });
  });

  it('refuses a wrong key, a wrong tunnel key, a wrong tag, and a reused key', () => {
    const invalid = { ok: false, reason: 'invalid' };
    const stranger = p256Key();
    expect(
      verifyRegistration({ ...input, body: { ...body, stepUpProof: signWith(stranger, DEVICE_REGISTER_TAG, fields) } }),
    ).toEqual(invalid);
    expect(verifyRegistration({ ...input, hostPublicKey: OTHER_HOST_KEY })).toEqual(invalid);
    expect(verifyRegistration({ ...input, sessionDeviceId: 'another-session' })).toEqual(invalid);
    expect(
      verifyRegistration({ ...input, body: { ...body, identityProof: signWith(identity, DEVICE_AUTH_TAG, fields) } }),
    ).toEqual(invalid);
    expect(verifyRegistration({ ...input, body: { ...body, stepUpPublicKey: identity.spki } })).toEqual(invalid);
    expect(verifyRegistration({ ...input, body: { ...body, platform: 'windows' } })).toEqual(invalid);
  });
});

describe('device authentication', () => {
  const identity = p256Key();
  const stepUp = p256Key();
  const record = trustedRecord(identity, stepUp);
  const find = (id: string): TrustedDeviceRecord | undefined => (id === record.id ? record : undefined);

  function begin(time = clock()) {
    const challenges = createDeviceChallenges({ now: time.now });
    const begun = deviceAuthChallenge({
      challenges,
      trustedDeviceId: record.id,
      nonce: nonce(),
      origin: ORIGIN,
      hostPublicKey: HOST_KEY,
      attest: (fields) => `attested:${fields.join('|')}`,
    });
    if (begun === undefined) throw new Error('expected a challenge');
    const signature = signWith(
      identity,
      DEVICE_AUTH_TAG,
      deviceAuthFields({
        origin: ORIGIN,
        challenge: begun.challenge,
        hostPublicKey: HOST_KEY,
        trustedDeviceId: record.id,
        channels: CHANNELS,
      }),
    );
    const body = { challengeId: begun.challengeId, trustedDeviceId: record.id, signature, channels: CHANNELS };
    return { challenges, begun, body, time };
  }

  it('accepts a fresh signature once and refuses its replay', () => {
    const { challenges, body } = begin();
    const input = { challenges, origin: ORIGIN, hostPublicKey: HOST_KEY, find, body };
    expect(verifyAuthentication(input)).toEqual({ ok: true, record, channels: CHANNELS });
    expect(verifyAuthentication(input)).toEqual({ ok: false });
    expect(challenges.size()).toBe(0);
  });

  it('refuses an expired challenge', () => {
    const { challenges, body, time } = begin();
    time.advance(120_000);
    expect(verifyAuthentication({ challenges, origin: ORIGIN, hostPublicKey: HOST_KEY, find, body })).toEqual({
      ok: false,
    });
  });

  it('refuses a signature from the wrong key, and burns the challenge anyway', () => {
    const { challenges, begun, body } = begin();
    const stranger = p256Key();
    const forged = signWith(
      stranger,
      DEVICE_AUTH_TAG,
      deviceAuthFields({
        origin: ORIGIN,
        challenge: begun.challenge,
        hostPublicKey: HOST_KEY,
        trustedDeviceId: record.id,
        channels: CHANNELS,
      }),
    );
    const input = { challenges, origin: ORIGIN, hostPublicKey: HOST_KEY, find };
    expect(verifyAuthentication({ ...input, body: { ...body, signature: forged } })).toEqual({ ok: false });
    expect(verifyAuthentication({ ...input, body })).toEqual({ ok: false });
  });

  it('refuses a challenge issued under another tunnel key', () => {
    const { challenges, body } = begin();
    expect(verifyAuthentication({ challenges, origin: ORIGIN, hostPublicKey: OTHER_HOST_KEY, find, body })).toEqual({
      ok: false,
    });
  });

  it('refuses a signature under the wrong tag', () => {
    const { challenges, begun, body } = begin();
    const wrongTag = signWith(
      identity,
      DEVICE_STEP_UP_TAG,
      deviceAuthFields({
        origin: ORIGIN,
        challenge: begun.challenge,
        hostPublicKey: HOST_KEY,
        trustedDeviceId: record.id,
        channels: CHANNELS,
      }),
    );
    expect(
      verifyAuthentication({
        challenges,
        origin: ORIGIN,
        hostPublicKey: HOST_KEY,
        find,
        body: { ...body, signature: wrongTag },
      }),
    ).toEqual({ ok: false });
  });

  it('refuses swapped channel keys, since all three are signed', () => {
    const { challenges, body } = begin();
    const swapped = { ...body, channels: { ...CHANNELS, http: 'relay-key' } };
    expect(verifyAuthentication({ challenges, origin: ORIGIN, hostPublicKey: HOST_KEY, find, body: swapped })).toEqual({
      ok: false,
    });
  });

  it('answers an unknown device id with the same shape, and that challenge never authenticates', () => {
    const challenges = createDeviceChallenges({ now: clock().now });
    const attest = (fields: readonly string[]): string => `attested:${fields.join('|')}`;
    const common = { challenges, origin: ORIGIN, hostPublicKey: HOST_KEY, attest };
    const known = deviceAuthChallenge({ ...common, trustedDeviceId: record.id, nonce: nonce() });
    const unknownNonce = nonce();
    const unknown = deviceAuthChallenge({ ...common, trustedDeviceId: 'nobody', nonce: unknownNonce });
    expect(Object.keys(unknown ?? {}).sort()).toEqual(Object.keys(known ?? {}).sort());
    expect(unknown?.attestation).toBe(`attested:${[ORIGIN, HOST_KEY, unknownNonce].join('|')}`);
    expect(unknown?.challenge).toMatch(/^[A-Za-z0-9_-]{43}$/u);
    if (unknown === undefined) throw new Error('expected a challenge');
    const signature = signWith(
      identity,
      DEVICE_AUTH_TAG,
      deviceAuthFields({
        origin: ORIGIN,
        challenge: unknown.challenge,
        hostPublicKey: HOST_KEY,
        trustedDeviceId: 'nobody',
        channels: CHANNELS,
      }),
    );
    expect(
      verifyAuthentication({
        challenges,
        origin: ORIGIN,
        hostPublicKey: HOST_KEY,
        find,
        body: { challengeId: unknown.challengeId, trustedDeviceId: 'nobody', signature, channels: CHANNELS },
      }),
    ).toEqual({ ok: false });
  });

  it('attests with the host channel key tag fields and refuses when the host cannot attest', () => {
    const challenges = createDeviceChallenges({ now: clock().now });
    expect(
      deviceAuthChallenge({
        challenges,
        trustedDeviceId: record.id,
        nonce: nonce(),
        origin: ORIGIN,
        hostPublicKey: HOST_KEY,
        attest: () => undefined,
      }),
    ).toBeUndefined();
    expect(challenges.size()).toBe(0);
    expect(HOST_CHANNEL_KEY_TAG).toBe('po/host-channel-key/v1');
  });

  it('keeps at most 1024 outstanding challenges, dropping the oldest', () => {
    const challenges = createDeviceChallenges({ now: clock().now });
    const first = challenges.issue(HOST_KEY, { kind: 'auth', trustedDeviceId: record.id });
    for (let index = 0; index < 1024; index += 1) challenges.issue(HOST_KEY, { kind: 'auth', trustedDeviceId: 'x' });
    expect(challenges.size()).toBe(1024);
    expect(challenges.take(first.id)).toBeUndefined();
  });
});

describe('device step-up', () => {
  const identity = p256Key();
  const stepUp = p256Key();
  const record = trustedRecord(identity, stepUp);

  function begin(time = clock()) {
    const challenges = createDeviceChallenges({ now: time.now });
    const begun = deviceStepUpChallenge({
      challenges,
      sessionDeviceId: SESSION_DEVICE,
      action: 'device.revoke',
      hostPublicKey: HOST_KEY,
    });
    const signature = signWith(
      stepUp,
      DEVICE_STEP_UP_TAG,
      deviceStepUpFields({
        origin: ORIGIN,
        action: 'device.revoke',
        sessionDeviceId: SESSION_DEVICE,
        challengeId: begun.ceremonyId,
        challenge: begun.challenge,
      }),
    );
    const input = {
      challenges,
      origin: ORIGIN,
      hostPublicKey: HOST_KEY,
      sessionDeviceId: SESSION_DEVICE,
      action: 'device.revoke',
      ceremonyId: begun.ceremonyId,
      signature,
      stepUpPublicKey: record.stepUpPublicKey,
    };
    return { begun, input, time };
  }

  it('accepts the biometric key once', () => {
    const { begun, input } = begin();
    expect(begun.kind).toBe('device-key');
    expect(verifyStepUp(input)).toBe(true);
    expect(verifyStepUp(input)).toBe(false);
  });

  it('refuses expiry after 60 seconds', () => {
    const { input, time } = begin();
    time.advance(60_000);
    expect(verifyStepUp(input)).toBe(false);
  });

  it('refuses the identity key, another action, another session, and another tunnel key', () => {
    expect(verifyStepUp({ ...begin().input, stepUpPublicKey: record.identityPublicKey })).toBe(false);
    expect(verifyStepUp({ ...begin().input, action: 'session.create' })).toBe(false);
    expect(verifyStepUp({ ...begin().input, sessionDeviceId: 'another-session' })).toBe(false);
    expect(verifyStepUp({ ...begin().input, hostPublicKey: OTHER_HOST_KEY })).toBe(false);
    expect(verifyStepUp({ ...begin().input, action: 'not.an.action' })).toBe(false);
  });

  it('refuses a step-up signature under the wrong tag or a reconnect challenge used for step-up', () => {
    const { begun, input } = begin();
    const wrongTag = signWith(
      stepUp,
      DEVICE_AUTH_TAG,
      deviceStepUpFields({
        origin: ORIGIN,
        action: 'device.revoke',
        sessionDeviceId: SESSION_DEVICE,
        challengeId: begun.ceremonyId,
        challenge: begun.challenge,
      }),
    );
    expect(verifyStepUp({ ...input, signature: wrongTag })).toBe(false);
    const challenges = createDeviceChallenges({ now: clock().now });
    const auth = challenges.issue(HOST_KEY, { kind: 'auth', trustedDeviceId: record.id });
    const crossed = signWith(
      stepUp,
      DEVICE_STEP_UP_TAG,
      deviceStepUpFields({
        origin: ORIGIN,
        action: 'device.revoke',
        sessionDeviceId: SESSION_DEVICE,
        challengeId: auth.id,
        challenge: auth.challenge,
      }),
    );
    expect(verifyStepUp({ ...input, challenges, ceremonyId: auth.id, signature: crossed })).toBe(false);
  });
});
