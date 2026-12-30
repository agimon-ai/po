import { t } from '@agimon-ai/po-core/native';
import { TAILCAT_ORIGIN } from '@agimon-ai/po-remote/remoteContract';
import { attestationBytes, verifyAttestation } from '@agimon-ai/po-web-security/browser';
import { Effect } from 'effect';
import * as SecureStore from 'expo-secure-store';
import { Platform } from 'react-native';

import {
  isLanTlsTrustError,
  LanTlsError,
  LAN_TLS_TRUST_ERROR_CODE,
  type PinnedLanTransport,
} from '../../../modules/po-lan-tls';
import { generateTailcatIdentity, TAILCAT_ADDRESS, validTailcatIdentity } from '../../../modules/po-tailcat';
import {
  createRemoteHttp,
  createSealedHttp,
  type RemoteHttp,
  type SealedHttpClient,
  type SealedHttpRequest,
} from '../../adapters/remoteHttp';
import { DeviceSignInError } from '../../dataTypes/deviceSignInError';
import { isCloudHost } from '../cloudHosts';
import { hostSnapshots } from '../hostSnapshots';
import { type PairingOptions, type Channels, establishChannels, pairDevice, parsePairingUrl } from '../pairing';
import {
  isRelayTrustError,
  PRIVATE_RELAY_CAPABILITY,
  PRIVATE_RELAY_ROUTE,
  RELAY_TRUST_ERROR_CODE,
} from '../relayTransport/route';

/*
 * Mirrors packages/core/po-core/src/constants/remote.ts, which po-core does not export through a
 * subpath the native client can import. Keep these byte-identical with that file.
 */
const REMOTE_API_ROUTE = '/api/remote';
const REMOTE_CHALLENGE_ROUTE = `${REMOTE_API_ROUTE}/challenge`;
const DEVICE_AUTH_CHALLENGE_ROUTE = `${REMOTE_API_ROUTE}/device-auth/challenge`;
const DEVICE_AUTH_AUTHENTICATE_ROUTE = `${REMOTE_API_ROUTE}/device-auth/authenticate`;
const TRUSTED_DEVICES_ROUTE = `${REMOTE_API_ROUTE}/trusted-devices`;
const STEP_UP_HEADER = 'x-po-assertion';
const HOST_CHANNEL_KEY_TAG = 'po/host-channel-key/v1';
const DEVICE_REGISTER_TAG = 'po/device-register/v1';
const DEVICE_AUTH_TAG = 'po/device-auth/v1';
const DEVICE_STEP_UP_TAG = 'po/device-step-up/v1';

const IDENTITY_KEY = 'po.device.identity.v1';
const STEP_UP_KEY = 'po.device.stepup.v1';
const HOSTS_KEY = 'po.hosts.v2';
const REVOKES_KEY = 'po.host-revokes.v1';
const RELAY_CAPABILITY_KEY = 'po.host.relay';
const TAILCAT_ROUTE_KEY = 'po.host.tailcat';

const IDENTITY_OPTIONS: SecureStore.SecureStoreOptions = {
  keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
};
/** Its own keychain service: expo-secure-store requires it for requireAuthentication items. */
const STEP_UP_OPTIONS: SecureStore.SecureStoreOptions = {
  keychainService: 'po.device.stepup',
  keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
  requireAuthentication: true,
};
const HOST_OPTIONS: SecureStore.SecureStoreOptions = {
  keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
};

const ECDSA_KEY = { name: 'ECDSA', namedCurve: 'P-256' } as const;
const ECDSA_SIGN = { name: 'ECDSA', hash: 'SHA-256' } as const;

export interface HostRecord {
  id: string;
  origin: string;
  /** QR-bound SHA-256 of the LAN leaf certificate DER, base64url without padding. */
  tlsCertificateSha256?: string;
  /** The Cloud relay route for a host with no reachable address. Its capability lives in its own keychain item. */
  relayRoute?: string;
  /** Reached over Tailcat at `TAILCAT_ORIGIN`. Its secret address and device key bundle live in their own keychain item. */
  tailcat?: true;
  trustedDeviceId: string;
  signer: { publicKey: string; revision: number };
  label: string;
  displayName?: string;
  displayNameEdited?: true;
  federationHostId?: string;
  /** The hub's federation enrollment generation; a removal only purges the generation it names. */
  enrollmentGeneration?: number;
  /** Optional account association. It never replaces this host's layer-2 QR pin. */
  person?: { issuer: string; subject: string };
  accountDeviceKeyId?: string;
}

interface StoredKey {
  publicKey: string;
  privateKey: string;
}

export interface TrustedSession {
  hostId: string;
  origin: string;
  http: RemoteHttp;
  channels: Channels;
  sealed: SealedHttpClient;
  /** Selected alongside HTTP by the composition root, never a global TLS trust override. A relay host carries its relay here. */
  lanTransport?: Pick<PinnedLanTransport, 'Socket' | 'close'>;
}

let current: TrustedSession | undefined;
const sessions = new Map<string, TrustedSession>();
const revokedHosts = new Map<string, HostRecord>();
let hostWrites: Promise<unknown> = Promise.resolve();

function serializeHosts<T>(run: () => Promise<T>): Promise<T> {
  const next = hostWrites.then(run);
  hostWrites = next.catch(() => undefined);
  return next;
}

export function currentSession(hostId?: string): TrustedSession | undefined {
  return hostId === undefined ? current : sessions.get(hostId);
}

export function retainSession(session: TrustedSession): TrustedSession {
  const previous = sessions.get(session.hostId);
  if (previous && previous !== session) {
    for (const channel of Object.values(previous.channels)) channel.reset();
    previous.http.clear();
    previous.lanTransport?.close();
  }
  sessions.set(session.hostId, session);
  current = session;
  return session;
}

function relayKey(hostId: string): string {
  return `${RELAY_CAPABILITY_KEY}.${hostId}`;
}

/** The route capability authorizes a connection only. It never leaves the keychain except to the relay adapter. */
export async function loadRelayCapability(hostId: string): Promise<string> {
  const value = await SecureStore.getItemAsync(relayKey(hostId), HOST_OPTIONS);
  if (value === null || !PRIVATE_RELAY_CAPABILITY.test(value))
    throw new Error(t('native.deviceTrust.relayLost', 'This relay host has lost its route capability. Pair it again.'));
  return value;
}

function tailcatKey(hostId: string): string {
  return `${TAILCAT_ROUTE_KEY}.${hostId}`;
}

/** The `tc...` address is a secret and the identity a private key, so both stay in the keychain. */
export async function loadTailcatRoute(hostId: string): Promise<{ address: string; identity: string }> {
  const text = await SecureStore.getItemAsync(tailcatKey(hostId), HOST_OPTIONS);
  const value: unknown = text === null ? undefined : JSON.parse(text);
  if (
    !isRecord(value) ||
    typeof value.address !== 'string' ||
    !TAILCAT_ADDRESS.test(value.address) ||
    typeof value.identity !== 'string' ||
    !validTailcatIdentity(value.identity)
  )
    throw new Error(t('native.deviceTrust.tailcatLost', 'This Tailcat host has lost its device key. Pair it again.'));
  return { address: value.address, identity: value.identity };
}

function keyFor(host: HostRecord, kind: 'identity' | 'stepup'): string {
  const base = kind === 'identity' ? IDENTITY_KEY : STEP_UP_KEY;
  return `${base}.${host.id}`;
}

function stepUpOptions(host: HostRecord): SecureStore.SecureStoreOptions {
  // The Face ID prompt reads the language when it is asked for.
  return {
    ...STEP_UP_OPTIONS,
    keychainService: `po.device.stepup.${host.id}`,
    authenticationPrompt: t('native.deviceTrust.confirmPrompt', 'Confirm this action in Po'),
  };
}

function base64UrlEncode(bytes: Uint8Array | ArrayBuffer): string {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let binary = '';
  for (const byte of view) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/u, '');
}

function base64UrlDecode(value: string): Uint8Array<ArrayBuffer> {
  const standard = value.replaceAll('-', '+').replaceAll('_', '/');
  const binary = atob(standard.padEnd(Math.ceil(standard.length / 4) * 4, '='));
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** S15: device trust needs a biometric step-up key, so a phone without biometrics cannot pair. */
export function assertBiometricsAvailable(): void {
  if (!SecureStore.canUseBiometricAuthentication())
    throw new Error(t('native.deviceTrust.biometricsRequired', 'Set up Face ID or a fingerprint to pair this phone.'));
}

async function generateKey(): Promise<{ stored: StoredKey; privateKey: CryptoKey }> {
  const pair = (await crypto.subtle.generateKey(ECDSA_KEY, true, ['sign', 'verify'])) as CryptoKeyPair;
  const publicKey = base64UrlEncode(await crypto.subtle.exportKey('spki', pair.publicKey));
  const privateKey = base64UrlEncode(await crypto.subtle.exportKey('pkcs8', pair.privateKey));
  return { stored: { publicKey, privateKey }, privateKey: pair.privateKey };
}

async function importPrivateKey(stored: StoredKey): Promise<CryptoKey> {
  return crypto.subtle.importKey('pkcs8', base64UrlDecode(stored.privateKey), ECDSA_KEY, false, ['sign']);
}

/** WebCrypto ECDSA emits IEEE P1363 (r || s), which is what the host verifies. */
async function sign(key: CryptoKey, tag: string, fields: readonly string[]): Promise<string> {
  return base64UrlEncode(await crypto.subtle.sign(ECDSA_SIGN, key, attestationBytes(tag, fields)));
}

function parseStoredKey(text: string | null): StoredKey | undefined {
  if (text === null) return undefined;
  const value: unknown = JSON.parse(text);
  if (!isRecord(value) || typeof value.publicKey !== 'string' || typeof value.privateKey !== 'string') {
    return undefined;
  }
  return { publicKey: value.publicKey, privateKey: value.privateKey };
}

function hostOf(value: unknown): (HostRecord & { revoked?: true }) | undefined {
  if (
    !isRecord(value) ||
    typeof value.origin !== 'string' ||
    (value.tlsCertificateSha256 !== undefined &&
      (typeof value.tlsCertificateSha256 !== 'string' || !/^[A-Za-z0-9_-]{43}$/u.test(value.tlsCertificateSha256))) ||
    (value.relayRoute !== undefined &&
      (typeof value.relayRoute !== 'string' ||
        !PRIVATE_RELAY_ROUTE.test(value.relayRoute) ||
        value.tlsCertificateSha256 !== undefined)) ||
    (value.tailcat !== undefined &&
      (value.tailcat !== true ||
        value.origin !== TAILCAT_ORIGIN ||
        value.tlsCertificateSha256 !== undefined ||
        value.relayRoute !== undefined)) ||
    typeof value.trustedDeviceId !== 'string' ||
    !value.trustedDeviceId ||
    typeof value.label !== 'string' ||
    (value.person !== undefined &&
      (!isRecord(value.person) ||
        typeof value.person.issuer !== 'string' ||
        typeof value.person.subject !== 'string')) ||
    (value.accountDeviceKeyId !== undefined && typeof value.accountDeviceKeyId !== 'string') ||
    !isRecord(value.signer) ||
    typeof value.signer.publicKey !== 'string' ||
    !value.signer.publicKey ||
    !Number.isSafeInteger(value.signer.revision) ||
    Number(value.signer.revision) < 0 ||
    typeof value.id !== 'string' ||
    !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(value.id)
  )
    return undefined;
  try {
    const url = new URL(value.origin);
    if (url.protocol !== 'https:' || url.origin !== value.origin) return undefined;
  } catch {
    return undefined;
  }
  return {
    id: value.id,
    origin: value.origin,
    ...(typeof value.tlsCertificateSha256 === 'string' ? { tlsCertificateSha256: value.tlsCertificateSha256 } : {}),
    ...(typeof value.relayRoute === 'string' ? { relayRoute: value.relayRoute } : {}),
    ...(value.tailcat === true ? { tailcat: true as const } : {}),
    trustedDeviceId: value.trustedDeviceId,
    label: value.label,
    ...(typeof value.displayName === 'string' && validHostDisplayName(value.displayName)
      ? { displayName: value.displayName }
      : {}),
    ...(value.displayNameEdited === true ? { displayNameEdited: true as const } : {}),
    ...(typeof value.federationHostId === 'string' && /^[A-Za-z0-9._:-]{1,128}$/u.test(value.federationHostId)
      ? { federationHostId: value.federationHostId }
      : {}),
    ...(validEnrollmentGeneration(value.enrollmentGeneration)
      ? { enrollmentGeneration: value.enrollmentGeneration }
      : {}),
    ...(isRecord(value.person) && typeof value.person.issuer === 'string' && typeof value.person.subject === 'string'
      ? { person: { issuer: value.person.issuer, subject: value.person.subject } }
      : {}),
    ...(typeof value.accountDeviceKeyId === 'string' ? { accountDeviceKeyId: value.accountDeviceKeyId } : {}),
    signer: { publicKey: value.signer.publicKey, revision: Number(value.signer.revision) },
    ...(value.revoked === true ? { revoked: true as const } : {}),
  };
}

async function readHosts(): Promise<Array<HostRecord & { revoked?: true }>> {
  const text = await SecureStore.getItemAsync(HOSTS_KEY, HOST_OPTIONS);
  if (text === null) return [];
  const value: unknown = JSON.parse(text);
  if (!Array.isArray(value)) throw new Error(t('native.deviceTrust.hostsInvalid', 'The saved host list is invalid.'));
  const hosts = value.map((entry) => hostOf(entry));
  if (hosts.some((entry) => entry === undefined))
    throw new Error(t('native.deviceTrust.hostsInvalid', 'The saved host list is invalid.'));
  const records = hosts as Array<HostRecord & { revoked?: true }>;
  if (
    new Set(records.map((host) => host.id)).size !== records.length ||
    new Set(records.map((host) => host.signer.publicKey)).size !== records.length
  )
    throw new Error(t('native.deviceTrust.hostsDuplicate', 'The saved host list has duplicate identities.'));
  return records;
}

export async function loadHosts(): Promise<HostRecord[]> {
  return serializeHosts(async () => {
    const hosts = await readHosts();
    for (const host of hosts) if (host.revoked) await clearHostKeys(host);
    const active = hosts.filter((host) => !host.revoked);
    if (active.length !== hosts.length) await SecureStore.setItemAsync(HOSTS_KEY, JSON.stringify(active), HOST_OPTIONS);
    return active;
  });
}

export async function loadHost(hostId?: string): Promise<HostRecord | undefined> {
  const hosts = await loadHosts();
  return hostId === undefined
    ? (hosts.find((host) => host.id === current?.hostId) ?? hosts[0])
    : hosts.find((host) => host.id === hostId);
}

async function saveHost(record: HostRecord & { revoked?: true }): Promise<void> {
  await serializeHosts(async () => {
    const hosts = await readHosts();
    const previous = hosts.find((host) => host.id === record.id);
    if (previous && previous.signer.publicKey !== record.signer.publicKey) throw new Error('Host signer changed.');
    if (hosts.some((host) => host.id !== record.id && host.signer.publicKey === record.signer.publicKey))
      throw new Error(
        t('native.deviceTrust.pairedElsewhere', 'This host was paired by another request. Reconnect it.'),
      );
    await SecureStore.setItemAsync(
      HOSTS_KEY,
      JSON.stringify([...hosts.filter((host) => host.id !== record.id), record]),
      HOST_OPTIONS,
    );
    if (!record.revoked) revokedHosts.delete(record.id);
  });
}

export function validHostDisplayName(value: string): boolean {
  return value === value.trim() && value.length >= 1 && value.length <= 64 && !/[\p{Cc}\p{Cf}]/u.test(value);
}

/** Also names Po Cloud hosts: they share the Cloud origin, so each falls back to its own label instead. */
export function hostDisplayName(host: Pick<HostRecord, 'displayName' | 'origin'>): string {
  return host.displayName ?? (isCloudHost(host) ? host.label : new URL(host.origin).hostname);
}

/** Renames the computer, never the phone label sent during registration. */
export async function renameHost(id: string, displayName: string): Promise<HostRecord> {
  if (!validHostDisplayName(displayName))
    throw new Error(
      t('native.deviceTrust.nameInvalid', 'Use a computer name of 1 to 64 characters without control characters.'),
    );
  return updateHostMetadata(id, { displayName, displayNameEdited: true });
}

async function updateHostMetadata(
  id: string,
  update: Partial<Pick<HostRecord, 'displayName' | 'displayNameEdited' | 'federationHostId' | 'enrollmentGeneration'>>,
): Promise<HostRecord> {
  return serializeHosts(async () => {
    const hosts = await readHosts();
    const host = hosts.find((entry) => entry.id === id && !entry.revoked);
    if (!host) throw new Error(t('native.deviceTrust.computerUnpaired', 'The computer is no longer paired.'));
    const updated = {
      ...host,
      ...update,
      ...(host.displayNameEdited && !update.displayNameEdited ? { displayName: host.displayName } : {}),
    };
    await SecureStore.setItemAsync(
      HOSTS_KEY,
      JSON.stringify(hosts.map((entry) => (entry === host ? updated : entry))),
      HOST_OPTIONS,
    );
    return updated;
  });
}

function validEnrollmentGeneration(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

/** Metadata comes only from this paired computer's sealed compositions response. */
export async function observeHostMetadata(id: string, body: unknown): Promise<HostRecord | undefined> {
  if (!isRecord(body)) return undefined;
  const host = await loadHost(id);
  if (!host) return undefined;
  const displayName =
    typeof body.displayName === 'string'
      ? body.displayName
          .replace(/[\p{Cc}\p{Cf}]/gu, '')
          .trim()
          .slice(0, 64)
      : undefined;
  const hostId = isRecord(body.network) ? body.network.hostId : body.hostId;
  const federationHostId = typeof hostId === 'string' && /^[A-Za-z0-9._:-]{1,128}$/u.test(hostId) ? hostId : undefined;
  const generation = isRecord(body.network) ? body.network.enrollmentGeneration : undefined;
  return updateHostMetadata(id, {
    ...(!host.displayNameEdited && displayName ? { displayName } : {}),
    ...(federationHostId ? { federationHostId } : {}),
    ...(validEnrollmentGeneration(generation) ? { enrollmentGeneration: generation } : {}),
  });
}

/** Account metadata does not alter the independently paired host keys. */
export async function associateHostAccount(
  id: string,
  account?: { issuer: string; subject: string; deviceId: string },
): Promise<void> {
  const host = await loadHost(id);
  if (!host) throw new Error(t('native.deviceTrust.reconnectFirst', 'Reconnect this paired hub first.'));
  hostSnapshots.purgeHost(host);
  await saveHost({
    ...host,
    person: account ? { issuer: account.issuer, subject: account.subject } : undefined,
    accountDeviceKeyId: account?.deviceId,
  });
}

function deviceLabel(): string {
  return Platform.OS === 'ios' ? 'iPhone' : 'Android phone';
}

function platformName(): 'ios' | 'android' {
  if (Platform.OS === 'ios' || Platform.OS === 'android') return Platform.OS;
  throw new Error('Device trust needs iOS or Android.');
}

/** The id of the session making the sealed request, read from the remote state's `self` entry. */
async function sessionDeviceIdOf(sealed: TrustedSession['sealed']): Promise<string> {
  const response = await sealed({ method: 'GET', target: REMOTE_API_ROUTE });
  const body: unknown = await response.json();
  const devices = isRecord(body) && isRecord(body.state) ? body.state.devices : undefined;
  const self = Array.isArray(devices) ? devices.find((device) => isRecord(device) && device.self === true) : undefined;
  if (!response.ok || !isRecord(self) || typeof self.id !== 'string' || !self.id) {
    throw new Error(t('native.deviceTrust.noSession', 'The host did not report this session.'));
  }
  return self.id;
}

/** Only this attempt owns these references. Never persist them before the host accepts both proofs. */
export async function prepareRegistrationKeys() {
  const generate = async () => ({ identity: await generateKey(), stepUp: await generateKey() });
  let keys: Awaited<ReturnType<typeof generate>> | undefined = await generate();
  return {
    publicKey: keys.identity.stored.publicKey,
    take() {
      if (!keys) throw new Error('Registration keys already disposed.');
      const prepared = keys;
      keys = undefined;
      return prepared;
    },
    dispose: () => {
      keys = undefined;
    },
  };
}

/** Registers fresh identity and step-up keys over the sealed gateway right after QR approval. */
export async function register(input: {
  prepared?: Awaited<ReturnType<typeof prepareRegistrationKeys>>;
  committed?: boolean;
  http: RemoteHttp;
  channels: Channels;
  hostPublicKey: string;
  trust: { publicKey: string; revision: number };
  tlsCertificateSha256?: string;
  relay?: { route: string; capability: string };
  tailcat?: { address: string };
}) {
  assertBiometricsAvailable();
  const platform = platformName();
  const origin = input.http.origin;
  const sealed = createSealedHttp(input.http, input.channels.http);
  const sessionDeviceId = await sessionDeviceIdOf(sealed);
  const { identity, stepUp } = (input.prepared ?? (await prepareRegistrationKeys())).take();
  // The device's own Tailcat key replaces the QR's pairing key, which the host drops once this succeeds.
  const tailcat = input.tailcat ? await generateTailcatIdentity() : undefined;
  const fields = [
    origin,
    input.hostPublicKey,
    sessionDeviceId,
    identity.stored.publicKey,
    stepUp.stored.publicKey,
    platform,
    ...(tailcat ? [tailcat.nodeKey] : []),
  ];
  const label = deviceLabel();
  const response = await sealed({
    method: 'POST',
    target: TRUSTED_DEVICES_ROUTE,
    headers: [['content-type', 'application/json']],
    body: JSON.stringify({
      identityPublicKey: identity.stored.publicKey,
      stepUpPublicKey: stepUp.stored.publicKey,
      label,
      platform,
      ...(tailcat ? { tailcatNodeKey: tailcat.nodeKey } : {}),
      identityProof: await sign(identity.privateKey, DEVICE_REGISTER_TAG, fields),
      stepUpProof: await sign(stepUp.privateKey, DEVICE_REGISTER_TAG, fields),
    }),
  });
  const body: unknown = await response.json();
  if (!response.ok || !isRecord(body) || typeof body.trustedDeviceId !== 'string' || !body.trustedDeviceId) {
    throw new Error(
      isRecord(body) && typeof body.error === 'string'
        ? body.error
        : t('native.deviceTrust.registrationFailed', 'Device registration failed.'),
    );
  }
  let grant: { pairingId: string; pairedAt: number } | undefined;
  if (input.committed) {
    if (
      response.status !== 201 ||
      body.reconnectRequired !== true ||
      body.pairingId !== sessionDeviceId ||
      typeof body.pairedAt !== 'number' ||
      !Number.isSafeInteger(body.pairedAt)
    )
      throw new Error('Invalid enrollment response.');
    grant = { pairingId: sessionDeviceId, pairedAt: body.pairedAt };
  }
  const previous = (await loadHosts()).find((host) => host.signer.publicKey === input.trust.publicKey);
  if (previous) hostSnapshots.purgeHost(previous);
  // Re-pairing the same computer keeps what the person and the account know about it: its id, name,
  // federation identity and account link. Only the transport, device and fresh keys are new.
  const {
    tlsCertificateSha256: _previousPin,
    relayRoute: _previousRelay,
    tailcat: _previousTailcat,
    ...kept
  } = previous ?? ({} as Partial<HostRecord>);
  const record: HostRecord = {
    ...kept,
    id: previous?.id ?? crypto.randomUUID(),
    origin,
    ...(input.tlsCertificateSha256 ? { tlsCertificateSha256: input.tlsCertificateSha256 } : {}),
    ...(input.relay ? { relayRoute: input.relay.route } : {}),
    ...(tailcat ? { tailcat: true as const } : {}),
    trustedDeviceId: body.trustedDeviceId,
    signer: {
      publicKey: input.trust.publicKey,
      revision: Math.max(previous?.signer.revision ?? 0, input.trust.revision),
    },
    label,
  };
  await SecureStore.setItemAsync(keyFor(record, 'identity'), JSON.stringify(identity.stored), IDENTITY_OPTIONS);
  await SecureStore.setItemAsync(keyFor(record, 'stepup'), JSON.stringify(stepUp.stored), stepUpOptions(record));
  if (input.relay) await SecureStore.setItemAsync(relayKey(record.id), input.relay.capability, HOST_OPTIONS);
  else await SecureStore.deleteItemAsync(relayKey(record.id), HOST_OPTIONS);
  if (input.tailcat && tailcat)
    await SecureStore.setItemAsync(
      tailcatKey(record.id),
      JSON.stringify({ address: input.tailcat.address, identity: tailcat.identity }),
      HOST_OPTIONS,
    );
  else await SecureStore.deleteItemAsync(tailcatKey(record.id), HOST_OPTIONS);
  await saveHost(record);
  if (grant) return { trustedDeviceId: body.trustedDeviceId, hostId: record.id, grant };
  retainSession({ hostId: record.id, origin, http: input.http, channels: input.channels, sealed });
  await retryHostRevokes(record);
  return { trustedDeviceId: body.trustedDeviceId, hostId: record.id, grant };
}

function deviceTrustError(cause: unknown): Error {
  if (cause instanceof Error) return cause;
  const error = new Error(String(cause), { cause });
  // Retain trust refusals from native transports even if they reject with a plain object.
  if (isLanTlsTrustError(cause)) return Object.assign(error, { code: LAN_TLS_TRUST_ERROR_CODE });
  if (isRelayTrustError(cause)) return Object.assign(error, { code: RELAY_TRUST_ERROR_CODE });
  return error;
}
/**
 * Five fresh challenges over about a minute, including an eight-second final attempt budget. `giveUp` is asked after
 * each failed attempt: true ends the retries there, for a caller with another way to reach the same computer.
 */
export async function reconnect(
  origin: string,
  fetcher: typeof fetch,
  options: {
    hostId?: string;
    expectedHostPublicKey?: string;
    newOrigin?: true;
    relay?: boolean;
    retain?: false;
    signal?: AbortSignal;
    giveUp?: () => boolean;
  } = {},
): Promise<TrustedSession> {
  const started = Date.now();
  const attemptsAt = [0, 4_000, 12_000, 28_000, 52_000];
  for (let attempt = 0; attempt < attemptsAt.length; attempt += 1) {
    options.signal?.throwIfAborted();
    if (attempt > 0) {
      const delayMs = Math.max(0, attemptsAt[attempt] - (Date.now() - started));
      await Effect.runPromise(
        Effect.callback<void, unknown>((resume) => {
          let settled = false;
          const finish = (effect: Effect.Effect<void, unknown>) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            options.signal?.removeEventListener('abort', cancel);
            resume(effect);
          };
          const cancel = () => finish(Effect.fail(options.signal?.reason));
          const timer = setTimeout(() => finish(Effect.void), delayMs);
          options.signal?.addEventListener('abort', cancel, { once: true });
          if (options.signal?.aborted) cancel();
          return Effect.sync(() => {
            clearTimeout(timer);
            options.signal?.removeEventListener('abort', cancel);
          });
        }),
      );
    }
    const deadline = AbortSignal.timeout(8_000);
    const signal = AbortSignal.any([deadline, ...(options.signal ? [options.signal] : [])]);
    let signingIn = true;
    const boundedFetch: typeof fetch = (input, init) => fetcher(input, signingIn ? { ...init, signal } : init);
    try {
      const session = await reconnectOnce(origin, boundedFetch, { ...options, signal });
      // The sign-in deadline must not outlive sign-in in the retained HTTP transport.
      signingIn = false;
      return session;
    } catch (error) {
      if (
        isLanTlsTrustError(error) ||
        isRelayTrustError(error) ||
        error instanceof DeviceSignInError ||
        options.signal?.aborted
      )
        throw deviceTrustError(error);
      if (options.giveUp?.() === true || attempt === attemptsAt.length - 1) {
        if (deadline.aborted)
          throw new Error(
            t('native.deviceTrust.reconnectTimeout', 'Reconnecting to this computer timed out. Try again.'),
            { cause: error },
          );
        throw deviceTrustError(error);
      }
    }
  }
  throw new Error(t('native.app.reconnectFailed', 'Could not reconnect.'));
}

async function reconnectOnce(
  origin: string,
  fetcher: typeof fetch,
  options: {
    hostId?: string;
    expectedHostPublicKey?: string;
    newOrigin?: true;
    relay?: boolean;
    retain?: false;
    signal?: AbortSignal;
  } = {},
): Promise<TrustedSession> {
  const host = (await loadHosts()).find((entry) =>
    options.hostId === undefined ? entry.origin === origin : entry.id === options.hostId,
  );
  // Relay and Tailcat hosts share their origin with others, so only their own id may select them.
  if ((host?.relayRoute || host?.tailcat) && options.hostId === undefined)
    throw new DeviceSignInError({
      message: 'A relay or Tailcat host is selected by its saved identity, never by origin.',
    });
  // A rescan proves a new address for the pinned signer before anything is saved.
  if (!host || (host.origin !== origin && !options.newOrigin))
    throw new DeviceSignInError({
      message: t('native.deviceTrust.notPaired', 'This phone is not paired with that host.'),
    });
  const identityStored = parseStoredKey(await SecureStore.getItemAsync(keyFor(host, 'identity'), IDENTITY_OPTIONS));
  if (!identityStored)
    throw new DeviceSignInError({
      message: t('native.deviceTrust.keyLost', 'This phone has lost its device key. Pair it again.'),
    });
  const http = createRemoteHttp(origin, fetcher, options.relay ?? host.relayRoute !== undefined);
  const nonce = base64UrlEncode(crypto.getRandomValues(new Uint8Array(32)));
  const begun = await http.direct(DEVICE_AUTH_CHALLENGE_ROUTE, { trustedDeviceId: host.trustedDeviceId, nonce });
  const challenge: unknown = await begun.json();
  if (
    !begun.ok ||
    !isRecord(challenge) ||
    typeof challenge.challengeId !== 'string' ||
    typeof challenge.challenge !== 'string' ||
    typeof challenge.hostPublicKey !== 'string' ||
    typeof challenge.attestation !== 'string'
  ) {
    if (begun.status === 401 || begun.status === 403)
      throw new DeviceSignInError({
        message: t('native.deviceTrust.challengeRefused', 'The host refused the device sign-in challenge.'),
      });
    throw new Error(
      t('native.deviceTrust.challengeUnavailable', 'The host could not issue a device sign-in challenge.'),
    );
  }
  const hostPublicKey = challenge.hostPublicKey;
  const attested = await verifyAttestation(
    host.signer.publicKey,
    HOST_CHANNEL_KEY_TAG,
    [origin, hostPublicKey, nonce],
    challenge.attestation,
  );
  // A signer that no longer verifies means the host lost or replaced its bundle key (S15).
  if (!attested)
    throw new DeviceSignInError({
      message: t('native.deviceTrust.identityChanged', 'Host identity changed. Pair this phone again.'),
    });
  if (options.expectedHostPublicKey !== undefined && options.expectedHostPublicKey !== hostPublicKey) {
    throw new DeviceSignInError({
      message: t('native.deviceTrust.keyMismatch', 'The attested host key does not match the QR.'),
    });
  }
  const { channels, keys } = await establishChannels(http, hostPublicKey);
  try {
    const signature = await sign(await importPrivateKey(identityStored), DEVICE_AUTH_TAG, [
      origin,
      challenge.challenge,
      hostPublicKey,
      host.trustedDeviceId,
      keys.session,
      keys.protocol,
      keys.http,
    ]);
    const finished = await http.direct(DEVICE_AUTH_AUTHENTICATE_ROUTE, {
      challengeId: challenge.challengeId,
      trustedDeviceId: host.trustedDeviceId,
      signature,
      channels: keys,
    });
    if (finished.status === 401 || finished.status === 403)
      throw new DeviceSignInError({
        message: t(
          'native.deviceTrust.untrusted',
          'Po on your computer no longer trusts this phone. Connect it again below.',
        ),
      });
    if (!finished.ok)
      throw new Error(t('native.deviceTrust.signInUnavailable', 'Device sign-in was temporarily unavailable.'));
    options.signal?.throwIfAborted();
    if (!http.cookie()) throw new Error('The native fetch implementation did not expose the device cookie.');
  } catch (error) {
    for (const channel of Object.values(channels)) channel.reset();
    http.clear();
    throw deviceTrustError(error);
  }
  const session: TrustedSession = {
    hostId: host.id,
    origin,
    http,
    channels,
    sealed: createSealedHttp(http, channels.http),
  };
  return options.retain === false ? session : retainSession(session);
}

/**
 * A rescanned QR. The same signer means the same host on a new tunnel: keep the device keys, move the
 * origin, never lower the pinned revision, and require the attested key to be the one on the QR.
 * A different signer is a different host and gets full pairing. If the device key no longer signs in
 * (revoked on the host, or lost here), the scanned QR still carries a valid invitation, so it falls
 * back to full pairing, which trusts the QR's own host key directly.
 */
/** `signal` cancels a pairing that is still waiting for host approval. */
export async function rescan(
  scanned: string,
  fetcher: typeof fetch,
  signal?: AbortSignal,
  options?: PairingOptions,
): Promise<TrustedSession> {
  signal?.throwIfAborted();
  const invitation = parsePairingUrl(scanned);
  const host = (await loadHosts()).find((entry) => entry.signer.publicKey === invitation.trust.publicKey);
  signal?.throwIfAborted();
  if (host?.tlsCertificateSha256 && !invitation.tlsCertificateSha256)
    throw new LanTlsError(
      t('native.deviceTrust.lanPinMissing', 'The pairing QR is missing this computer’s LAN certificate pin.'),
      LAN_TLS_TRUST_ERROR_CODE,
    );
  // A LAN-pinned host is never moved to another route by a rescan (not supported yet). Forget it to re-pair.
  if (host?.tlsCertificateSha256 && invitation.relay)
    throw new Error(
      t(
        'native.deviceTrust.pairedDifferently',
        'This computer is paired for a different connection. Forget it before pairing a new way.',
      ),
    );
  // A public tunnel and a private relay are two routes to the same pinned host. An explicit rescan may
  // switch between them, but only after the new route proves the signer; it never falls back to pairing.
  const switching = host !== undefined && (host.relayRoute !== undefined) !== (invitation.relay !== undefined);
  const pair = async (): Promise<TrustedSession> => {
    const paired = await pairDevice(scanned, fetcher, signal, options);
    const record = (await loadHosts()).find((entry) => entry.signer.publicKey === paired.trust.publicKey);
    const session = record && currentSession(record.id);
    if (!session) throw new Error(t('native.deviceTrust.pairingNoSession', 'Pairing did not leave a trusted session.'));
    return session;
  };
  if (!host) return pair();
  // A Tailcat route change needs a fresh device key that the host allowlists, which only pairing registers.
  if (invitation.tailcat || host.tailcat) return pair();
  let session: TrustedSession;
  try {
    // Nothing is saved until the new address proves it is this computer, so a failed or cancelled
    // rescan leaves the saved address and keys exactly as they were.
    session = await reconnect(invitation.origin, fetcher, {
      hostId: host.id,
      expectedHostPublicKey: invitation.hostPublicKey,
      ...(invitation.origin === host.origin ? {} : { newOrigin: true as const }),
      relay: invitation.relay !== undefined,
      retain: false,
      signal,
    });
  } catch (error) {
    if (switching || isLanTlsTrustError(error)) throw deviceTrustError(error);
    signal?.throwIfAborted();
    return pair();
  }
  signal?.throwIfAborted();
  options?.progress?.('finishing');
  const latest = (await loadHosts()).find((entry) => entry.id === host.id) ?? host;
  const { relayRoute: _previousRoute, ...rest } = latest;
  const previousCapability = await SecureStore.getItemAsync(relayKey(host.id), HOST_OPTIONS);
  // The old session stays retained until storage commits; a failed commit restores the saved capability.
  try {
    if (invitation.relay) await SecureStore.setItemAsync(relayKey(host.id), invitation.relay.capability, HOST_OPTIONS);
    await saveHost({
      ...rest,
      origin: invitation.origin,
      tlsCertificateSha256: invitation.tlsCertificateSha256,
      ...(invitation.relay ? { relayRoute: invitation.relay.route } : {}),
      signer: {
        publicKey: latest.signer.publicKey,
        revision: Math.max(latest.signer.revision, invitation.trust.revision),
      },
    });
  } catch (error) {
    for (const channel of Object.values(session.channels)) channel.reset();
    session.http.clear();
    const failure = deviceTrustError(error);
    try {
      if (previousCapability === null) await SecureStore.deleteItemAsync(relayKey(host.id), HOST_OPTIONS);
      else await SecureStore.setItemAsync(relayKey(host.id), previousCapability, HOST_OPTIONS);
    } catch (rollbackError) {
      throw new AggregateError(
        [failure, deviceTrustError(rollbackError)],
        'Could not restore the previous relay capability.',
        {
          cause: failure,
        },
      );
    }
    throw failure;
  }
  if (!invitation.relay && latest.relayRoute !== undefined)
    await SecureStore.deleteItemAsync(relayKey(host.id), HOST_OPTIONS);
  return retainSession(session);
}

/**
 * Answers a device-key step-up challenge with the biometric key and returns the assertion header value.
 * `signal` stops it before the Face ID prompt; the challenge exchange already sent still completes.
 */
export async function stepUp(action: string, signal?: AbortSignal, hostId?: string): Promise<string> {
  const session = currentSession(hostId);
  if (!session) throw new Error(t('native.deviceTrust.noTrustedSession', 'No trusted session is active.'));
  const host = await loadHost(session.hostId);
  if (!host)
    throw new DeviceSignInError({ message: t('native.deviceTrust.hostUnpaired', 'The host is no longer paired.') });
  signal?.throwIfAborted();
  if (currentSession(session.hostId) !== session)
    throw new DeviceSignInError({ message: 'The trusted session changed.' });
  const response = await session.sealed({
    method: 'POST',
    target: REMOTE_CHALLENGE_ROUTE,
    headers: [['content-type', 'application/json']],
    body: JSON.stringify({ action }),
  });
  const begun: unknown = await response.json();
  if (
    !response.ok ||
    !isRecord(begun) ||
    begun.kind !== 'device-key' ||
    typeof begun.ceremonyId !== 'string' ||
    typeof begun.challenge !== 'string'
  ) {
    throw new Error(t('native.deviceTrust.stepUpUnavailable', 'The host did not issue a device step-up challenge.'));
  }
  signal?.throwIfAborted();
  const sessionDeviceId = await sessionDeviceIdOf(session.sealed);
  signal?.throwIfAborted();
  // Reading the step-up item is what shows the biometric prompt; null means biometrics changed.
  const stored = parseStoredKey(await SecureStore.getItemAsync(keyFor(host, 'stepup'), stepUpOptions(host)));
  if (!stored)
    throw new Error(
      t('native.deviceTrust.biometricUnavailable', 'Biometric confirmation was unavailable. Pair this phone again.'),
    );
  const signature = await sign(await importPrivateKey(stored), DEVICE_STEP_UP_TAG, [
    session.origin,
    action,
    sessionDeviceId,
    begun.ceremonyId,
    begun.challenge,
  ]);
  return base64UrlEncode(new TextEncoder().encode(JSON.stringify({ ceremonyId: begun.ceremonyId, signature })));
}

/**
 * Sends a sealed request and, on a step-up 401, confirms with biometrics and retries exactly once.
 * Once `signal` aborts, nothing further is sent: an exchange already sent completes to keep nonce order,
 * but no ceremony starts and no retry follows a Face ID confirmation the caller no longer wants.
 */
export async function fetchWithStepUp(
  request: SealedHttpRequest,
  action?: string,
  signal?: AbortSignal,
  hostId?: string,
): Promise<Response> {
  const session = currentSession(hostId);
  if (!session) throw new Error(t('native.deviceTrust.noTrustedSession', 'No trusted session is active.'));
  const sealed = session.sealed;
  signal?.throwIfAborted();
  const effectiveSignal =
    signal && request.signal ? AbortSignal.any([request.signal, signal]) : (signal ?? request.signal);
  const first = await sealed(effectiveSignal ? { ...request, signal: effectiveSignal } : request);
  if (first.status !== 401) return first;
  signal?.throwIfAborted();
  let required = action;
  if (required === undefined) {
    const body: unknown = await first
      .clone()
      .json()
      .catch(() => undefined);
    if (isRecord(body) && typeof body.action === 'string') required = body.action;
  }
  if (required === undefined) return first;
  if (currentSession(session.hostId) !== session)
    throw new DeviceSignInError({ message: 'The trusted session changed.' });
  const assertion = await stepUp(required, signal, session.hostId);
  signal?.throwIfAborted();
  if (currentSession(session.hostId) !== session)
    throw new DeviceSignInError({ message: 'The trusted session changed.' });
  const headers = (request.headers ?? []).filter(([name]) => name.toLowerCase() !== STEP_UP_HEADER);
  return sealed({
    ...request,
    headers: [...headers, [STEP_UP_HEADER, assertion]],
    ...(effectiveSignal ? { signal: effectiveSignal } : {}),
  });
}

/** Revoke-only metadata survives local key deletion, never reconnect credentials. */
export interface PendingHostRevoke {
  trustedDeviceId: string;
  origin: string;
  publicKey: string;
}

export async function pendingHostRevokes(): Promise<PendingHostRevoke[]> {
  const text = await SecureStore.getItemAsync(REVOKES_KEY, HOST_OPTIONS);
  const value: unknown = text ? JSON.parse(text) : [];
  if (
    !Array.isArray(value) ||
    !value.every(
      (entry: unknown) =>
        isRecord(entry) &&
        typeof entry.trustedDeviceId === 'string' &&
        !!entry.trustedDeviceId &&
        typeof entry.origin === 'string' &&
        typeof entry.publicKey === 'string' &&
        !!entry.publicKey,
    )
  )
    throw new Error(t('native.deviceTrust.revokesInvalid', 'The saved revoke queue is invalid.'));
  return value as PendingHostRevoke[];
}

/** A new QR pairing may revoke only the old device at the same pinned computer. */
export async function retryHostRevokes(host: HostRecord): Promise<boolean> {
  const pending = await pendingHostRevokes();
  for (const item of pending) {
    if (item.publicKey !== host.signer.publicKey || item.trustedDeviceId === host.trustedDeviceId) continue;
    const response = await fetchWithStepUp(
      { method: 'DELETE', target: `${TRUSTED_DEVICES_ROUTE}/${encodeURIComponent(item.trustedDeviceId)}` },
      'device.revoke',
      undefined,
      host.id,
    ).catch(() => undefined);
    // A failed remote retry leaves durable work in place and does not undo a fresh pairing.
    if (!response?.ok) return false;
    await serializeHosts(async () => {
      const queue = await pendingHostRevokes();
      await SecureStore.setItemAsync(
        REVOKES_KEY,
        JSON.stringify(
          queue.filter((entry) => entry.publicKey !== item.publicKey || entry.trustedDeviceId !== item.trustedDeviceId),
        ),
        HOST_OPTIONS,
      );
    });
  }
  return true;
}

/** Phone-local forget never waits for the computer and never claims account removal. */
export async function forgetHost(hostId = current?.hostId, queueRevoke = true): Promise<void> {
  const host = (hostId && revokedHosts.get(hostId)) || (await loadHost(hostId));
  if (!host) return;
  hostSnapshots.purgeHost(host);
  await serializeHosts(async () => {
    if (queueRevoke) {
      const queue = await pendingHostRevokes();
      if (
        !queue.some((item) => item.publicKey === host.signer.publicKey && item.trustedDeviceId === host.trustedDeviceId)
      )
        queue.push({ trustedDeviceId: host.trustedDeviceId, origin: host.origin, publicKey: host.signer.publicKey });
      await SecureStore.setItemAsync(REVOKES_KEY, JSON.stringify(queue), HOST_OPTIONS);
    }
  });
  revokedHosts.set(host.id, host);
  await saveHost({ ...host, revoked: true });
  await serializeHosts(async () => {
    await clearHostKeys(host);
    const hosts = await readHosts();
    await SecureStore.setItemAsync(
      HOSTS_KEY,
      JSON.stringify(hosts.filter((entry) => entry.id !== host.id)),
      HOST_OPTIONS,
    );
    revokedHosts.delete(host.id);
  });
}

async function clearHostKeys(host: HostRecord): Promise<void> {
  const session = sessions.get(host.id);
  if (session) {
    for (const channel of Object.values(session.channels)) channel.reset();
    session.http.clear();
    session.lanTransport?.close();
    sessions.delete(host.id);
    if (current === session) current = undefined;
  }
  await SecureStore.deleteItemAsync(relayKey(host.id), HOST_OPTIONS);
  await SecureStore.deleteItemAsync(tailcatKey(host.id), HOST_OPTIONS);
  await SecureStore.deleteItemAsync(keyFor(host, 'identity'), IDENTITY_OPTIONS);
  await SecureStore.deleteItemAsync(keyFor(host, 'stepup'), { keychainService: stepUpOptions(host).keychainService });
}
