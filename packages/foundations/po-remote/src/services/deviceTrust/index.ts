/**
 * Native device trust: message layout, key checks, and single-use challenges.
 *
 * A phone paired by QR registers two P-256 keys over the sealed gateway: an
 * identity key that signs silent reconnects, and a step-up key that only
 * biometrics unlock. Every signed message is `tag + "\n" + JSON.stringify(fields)`
 * with the fields in the fixed order below, so the phone and the host build the
 * same bytes and no message can be passed off as another or as a manifest.
 *
 * No I/O and no hidden clock: the caller passes the clock, the challenge store,
 * and the record lookup, so every rule here is testable without a server.
 */

import type { PoHostCryptoService } from '@agimon-ai/po-contract';
import { verifyDeviceSignature, type WebSecurityCryptoInput } from '@agimon-ai/po-web-security/deviceProof';
import { Result } from 'effect';
import { Base64Url } from 'effect/encoding';

import {
  DEVICE_AUTH_CHALLENGE_TTL_MS,
  DEVICE_CHALLENGE_LIMIT,
  DEVICE_STEP_UP_CHALLENGE_TTL_MS,
} from '../../constants/remote';
import { DEVICE_AUTH_TAG, DEVICE_REGISTER_TAG, DEVICE_STEP_UP_TAG } from '../../constants/remoteContract';
import type { DeviceTrust, TrustedDeviceRecord } from '../../types/remote';
import type { TrustedDevicePlatform } from '../../types/remoteContract';
import { sanitizeUserAgent } from '../deviceSessions';
import { clientCommitment } from '../pairingCommitment';
import { sha256 } from '../remoteBytes';
import { isStepUpAction, type StepUpAction } from '../webauthnPolicy';

/** Challenges and nonces are 32 random bytes, which is 43 base64url characters. */
const RANDOM_BYTES = 32;
const RANDOM_VALUE = /^[A-Za-z0-9_-]{43}$/u;
const CHALLENGE_ID_BYTES = 16;
/** Opaque ids: trusted device ids, session device ids, and challenge ids. */
const OPAQUE_ID = /^[A-Za-z0-9_-]{1,64}$/u;
const MAX_SPKI_LENGTH = 512;
const MAX_CHANNEL_KEY_LENGTH = 128;
const MAX_SIGNATURE_LENGTH = 128;
const BASE64URL = /^[A-Za-z0-9_-]+$/u;
const PLATFORMS: ReadonlySet<string> = new Set<TrustedDevicePlatform>(['ios', 'android']);
const TAILCAT_NODE_KEY = /^nodekey:[0-9a-f]{64}$/u;

export type DeviceChallengePurpose =
  | { kind: 'auth'; trustedDeviceId: string }
  | { kind: 'step-up'; sessionDeviceId: string; action: StepUpAction };

export interface DeviceChallenge {
  id: string;
  challenge: string;
  /** The tunnel key in force when the challenge was issued; it must still be the current one. */
  hostPublicKey: string;
  issuedAt: number;
  purpose: DeviceChallengePurpose;
}

export interface DeviceChallenges {
  issue(hostPublicKey: string, purpose: DeviceChallengePurpose): DeviceChallenge;
  /** Removes and returns a live challenge. Undefined when unknown, already used, or expired. */
  take(id: string): DeviceChallenge | undefined;
  /** Drops every challenge the predicate selects, such as those of a revoked device. */
  dropWhere(predicate: (challenge: DeviceChallenge) => boolean): void;
  clear(): void;
  size(): number;
}

export interface DeviceChallengesOptions {
  now: () => number;
  /** Base64url random value of the given byte length; injectable for tests. */
  random?: (bytes: number) => string;
}

export interface DeviceChannelKeys {
  session: string;
  protocol: string;
  http: string;
}

export type RegistrationVerdict =
  | {
      ok: true;
      identityPublicKey: string;
      stepUpPublicKey: string;
      label: string;
      platform: TrustedDevicePlatform;
      tailcatNodeKey?: string;
    }
  | { ok: false; reason: 'not-pairing' | 'invalid' };

export type AuthenticationVerdict =
  | { ok: true; record: TrustedDeviceRecord; channels: DeviceChannelKeys }
  | { ok: false };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isBase64Url(value: unknown, maximum: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= maximum && BASE64URL.test(value);
}

function ttlOf(purpose: DeviceChallengePurpose): number {
  return purpose.kind === 'auth' ? DEVICE_AUTH_CHALLENGE_TTL_MS : DEVICE_STEP_UP_CHALLENGE_TTL_MS;
}

/** `po/host-channel-key/v1`, signed by the host bundle signer. */
export function hostChannelKeyFields(origin: string, hostPublicKey: string, deviceNonce: string): string[] {
  return [origin, hostPublicKey, deviceNonce];
}

/**
 * `po/device-register/v1`, signed by the identity key and separately by the step-up key. A Tailcat client
 * key is appended only when the device sends one, so registrations without it sign the same fields as before.
 */
export function deviceRegisterFields(input: {
  origin: string;
  hostPublicKey: string;
  sessionDeviceId: string;
  identityPublicKey: string;
  stepUpPublicKey: string;
  platform: string;
  tailcatNodeKey?: string;
}): string[] {
  return [
    input.origin,
    input.hostPublicKey,
    input.sessionDeviceId,
    input.identityPublicKey,
    input.stepUpPublicKey,
    input.platform,
    ...(input.tailcatNodeKey === undefined ? [] : [input.tailcatNodeKey]),
  ];
}

/** `po/device-auth/v1`, signed by the identity key. All three channel keys are covered. */
export function deviceAuthFields(input: {
  origin: string;
  challenge: string;
  hostPublicKey: string;
  trustedDeviceId: string;
  channels: DeviceChannelKeys;
}): string[] {
  return [
    input.origin,
    input.challenge,
    input.hostPublicKey,
    input.trustedDeviceId,
    input.channels.session,
    input.channels.protocol,
    input.channels.http,
  ];
}

/** `po/device-step-up/v1`, signed by the biometric step-up key. */
export function deviceStepUpFields(input: {
  origin: string;
  action: string;
  sessionDeviceId: string;
  challengeId: string;
  challenge: string;
}): string[] {
  return [input.origin, input.action, input.sessionDeviceId, input.challengeId, input.challenge];
}

/** Whether a value is a base64url DER SPKI for an EC P-256 public key, the only kind a device may register. */
export function isP256PublicKey(hostCrypto: PoHostCryptoService, value: unknown): value is string {
  if (!isBase64Url(value, MAX_SPKI_LENGTH)) return false;
  try {
    return hostCrypto.isP256Spki(Result.getOrThrow(Base64Url.decode(value)));
  } catch {
    // Not a parseable SPKI, which is the answer: refuse it.
    return false;
  }
}

/** Whether a value is a fresh-looking 32-byte base64url nonce. */
export function isDeviceNonce(value: unknown): value is string {
  return typeof value === 'string' && RANDOM_VALUE.test(value);
}

export function isOpaqueId(value: unknown): value is string {
  return typeof value === 'string' && OPAQUE_ID.test(value);
}

/**
 * Single-use challenges, bounded in count and lifetime.
 *
 * Deleted on first `take`, whatever the outcome of the check that follows, so a
 * challenge cannot be retried. Expired entries are swept on every issue, and the
 * oldest entry goes when the store is full.
 */
export function createDeviceChallenges(options: DeviceChallengesOptions): DeviceChallenges {
  const random =
    options.random ?? ((bytes: number): string => Base64Url.encode(crypto.getRandomValues(new Uint8Array(bytes))));
  const pending = new Map<string, DeviceChallenge>();
  const live = (entry: DeviceChallenge, at: number): boolean => at - entry.issuedAt < ttlOf(entry.purpose);

  return {
    issue(hostPublicKey, purpose) {
      const at = options.now();
      for (const [id, entry] of pending) if (!live(entry, at)) pending.delete(id);
      while (pending.size >= DEVICE_CHALLENGE_LIMIT) {
        const oldest = pending.keys().next().value;
        if (oldest === undefined) break;
        pending.delete(oldest);
      }
      const entry: DeviceChallenge = {
        id: random(CHALLENGE_ID_BYTES),
        challenge: random(RANDOM_BYTES),
        hostPublicKey,
        issuedAt: at,
        purpose,
      };
      pending.set(entry.id, entry);
      return entry;
    },

    take(id) {
      const entry = pending.get(id);
      if (entry === undefined) return undefined;
      pending.delete(id);
      return live(entry, options.now()) ? entry : undefined;
    },

    dropWhere(predicate) {
      for (const [id, entry] of pending) if (predicate(entry)) pending.delete(id);
    },

    clear: () => pending.clear(),
    size: () => pending.size,
  };
}

/**
 * The public reconnect challenge.
 *
 * It never consults the trusted-device list, so a known id and an unknown one
 * produce the same shape and the route cannot be used to enumerate devices.
 * The attestation proves the fresh tunnel key with the signer the phone pinned
 * at pairing, over the phone's own nonce. Undefined while the host cannot attest.
 */
export function deviceAuthChallenge(input: {
  challenges: DeviceChallenges;
  trustedDeviceId: string;
  nonce: string;
  origin: string;
  hostPublicKey: string;
  attest: (fields: readonly string[]) => string | undefined;
}): { challengeId: string; challenge: string; hostPublicKey: string; attestation: string } | undefined {
  const attestation = input.attest(hostChannelKeyFields(input.origin, input.hostPublicKey, input.nonce));
  if (attestation === undefined) return undefined;
  const issued = input.challenges.issue(input.hostPublicKey, { kind: 'auth', trustedDeviceId: input.trustedDeviceId });
  return { challengeId: issued.id, challenge: issued.challenge, hostPublicKey: input.hostPublicKey, attestation };
}

/** A step-up challenge bound to one action and one session, answered by the biometric key. */
export function deviceStepUpChallenge(input: {
  challenges: DeviceChallenges;
  sessionDeviceId: string;
  action: StepUpAction;
  hostPublicKey: string;
}): { ceremonyId: string; challenge: string; kind: 'device-key' } {
  const issued = input.challenges.issue(input.hostPublicKey, {
    kind: 'step-up',
    sessionDeviceId: input.sessionDeviceId,
    action: input.action,
  });
  return { ceremonyId: issued.id, challenge: issued.challenge, kind: 'device-key' };
}

/**
 * Checks a registration from a sealed `pairing` session.
 *
 * Both keys must be distinct P-256 SPKIs and both must sign the same
 * `po/device-register/v1` message, which binds them to this origin, this
 * tunnel key, and this exact session.
 */
export function verifyRegistration(input: {
  hostCrypto: PoHostCryptoService;
  webSecurityCrypto: WebSecurityCryptoInput;
  origin: string;
  hostPublicKey: string;
  sessionDeviceId: string;
  trust: DeviceTrust | undefined;
  body: unknown;
}): RegistrationVerdict {
  if (input.trust?.kind !== 'pairing' && input.trust?.kind !== 'pairing-enrollment')
    return { ok: false, reason: 'not-pairing' };
  const { hostCrypto } = input;
  const body = input.body;
  if (!isRecord(body)) return { ok: false, reason: 'invalid' };
  const { identityPublicKey, stepUpPublicKey, label, platform, identityProof, stepUpProof, tailcatNodeKey } = body;
  if (
    !isP256PublicKey(hostCrypto, identityPublicKey) ||
    !isP256PublicKey(hostCrypto, stepUpPublicKey) ||
    (input.trust.kind === 'pairing-enrollment' &&
      input.trust.commitment !==
        clientCommitment(identityPublicKey, (message) => Base64Url.encode(sha256(hostCrypto, message)))) ||
    identityPublicKey === stepUpPublicKey ||
    typeof label !== 'string' ||
    typeof platform !== 'string' ||
    !PLATFORMS.has(platform) ||
    !isBase64Url(identityProof, MAX_SIGNATURE_LENGTH) ||
    !isBase64Url(stepUpProof, MAX_SIGNATURE_LENGTH) ||
    (tailcatNodeKey !== undefined && (typeof tailcatNodeKey !== 'string' || !TAILCAT_NODE_KEY.test(tailcatNodeKey)))
  )
    return { ok: false, reason: 'invalid' };
  const fields = deviceRegisterFields({
    origin: input.origin,
    hostPublicKey: input.hostPublicKey,
    sessionDeviceId: input.sessionDeviceId,
    identityPublicKey,
    stepUpPublicKey,
    platform,
    ...(tailcatNodeKey === undefined ? {} : { tailcatNodeKey }),
  });
  if (
    !verifyDeviceSignature(identityPublicKey, DEVICE_REGISTER_TAG, fields, identityProof, input.webSecurityCrypto) ||
    !verifyDeviceSignature(stepUpPublicKey, DEVICE_REGISTER_TAG, fields, stepUpProof, input.webSecurityCrypto)
  )
    return { ok: false, reason: 'invalid' };
  return {
    ok: true,
    identityPublicKey,
    stepUpPublicKey,
    // Attacker-supplied and shown in the host UI, so it is cleaned like a user agent.
    label: sanitizeUserAgent(label),
    platform: platform as TrustedDevicePlatform,
    ...(tailcatNodeKey === undefined ? {} : { tailcatNodeKey }),
  };
}

function channelKeysOf(value: unknown): DeviceChannelKeys | undefined {
  if (!isRecord(value)) return undefined;
  const { session, protocol, http } = value;
  if (
    !isBase64Url(session, MAX_CHANNEL_KEY_LENGTH) ||
    !isBase64Url(protocol, MAX_CHANNEL_KEY_LENGTH) ||
    !isBase64Url(http, MAX_CHANNEL_KEY_LENGTH)
  )
    return undefined;
  if (session === protocol || session === http || protocol === http) return undefined;
  return { session, protocol, http };
}

/**
 * Checks a device sign-in. The challenge is consumed before anything else is
 * looked at, so every attempt, good or bad, burns it.
 */
export function verifyAuthentication(input: {
  webSecurityCrypto: WebSecurityCryptoInput;
  challenges: DeviceChallenges;
  origin: string;
  /** The tunnel key in force now; a challenge issued under another one is refused. */
  hostPublicKey: string | undefined;
  find: (trustedDeviceId: string) => TrustedDeviceRecord | undefined;
  body: unknown;
}): AuthenticationVerdict {
  const body = input.body;
  if (!isRecord(body) || !isOpaqueId(body.challengeId)) return { ok: false };
  const issued = input.challenges.take(body.challengeId);
  if (issued === undefined || issued.purpose.kind !== 'auth') return { ok: false };
  if (input.hostPublicKey === undefined || issued.hostPublicKey !== input.hostPublicKey) return { ok: false };
  if (!isOpaqueId(body.trustedDeviceId) || body.trustedDeviceId !== issued.purpose.trustedDeviceId)
    return { ok: false };
  if (!isBase64Url(body.signature, MAX_SIGNATURE_LENGTH)) return { ok: false };
  const channels = channelKeysOf(body.channels);
  if (channels === undefined) return { ok: false };
  const record = input.find(body.trustedDeviceId);
  if (record === undefined) return { ok: false };
  const fields = deviceAuthFields({
    origin: input.origin,
    challenge: issued.challenge,
    hostPublicKey: issued.hostPublicKey,
    trustedDeviceId: record.id,
    channels,
  });
  if (
    !verifyDeviceSignature(record.identityPublicKey, DEVICE_AUTH_TAG, fields, body.signature, input.webSecurityCrypto)
  )
    return { ok: false };
  return { ok: true, record, channels };
}

/** Checks a biometric step-up signature for one action from one device-key session. */
export function verifyStepUp(input: {
  webSecurityCrypto: WebSecurityCryptoInput;
  challenges: DeviceChallenges;
  origin: string;
  hostPublicKey: string | undefined;
  sessionDeviceId: string;
  action: string;
  ceremonyId: unknown;
  signature: unknown;
  stepUpPublicKey: string;
}): boolean {
  if (!isOpaqueId(input.ceremonyId) || !isStepUpAction(input.action)) return false;
  const issued = input.challenges.take(input.ceremonyId);
  if (issued === undefined || issued.purpose.kind !== 'step-up') return false;
  if (input.hostPublicKey === undefined || issued.hostPublicKey !== input.hostPublicKey) return false;
  if (issued.purpose.sessionDeviceId !== input.sessionDeviceId || issued.purpose.action !== input.action) return false;
  if (!isBase64Url(input.signature, MAX_SIGNATURE_LENGTH)) return false;
  return verifyDeviceSignature(
    input.stepUpPublicKey,
    DEVICE_STEP_UP_TAG,
    deviceStepUpFields({
      origin: input.origin,
      action: input.action,
      sessionDeviceId: input.sessionDeviceId,
      challengeId: issued.id,
      challenge: issued.challenge,
    }),
    input.signature,
    input.webSecurityCrypto,
  );
}
