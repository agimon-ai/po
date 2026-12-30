import type { PoHostProcessService } from '@agimon-ai/po-contract';
import { federationEnrollmentGeneration, type FederationPrincipal } from '@agimon-ai/po-core';
import { poHomeDirectory } from '@agimon-ai/po-core/piSettings';
import type { HubFederationPlatform, HubTrustState } from '@agimon-ai/po-federation';
import type { Path } from 'effect';

import { TRUSTED_DEVICE_LIMIT } from '../../constants/remote';
import type { TrustedDeviceRecord } from '../../types/remote';
import type { RemoteAccessSettings } from '../../types/remoteContract';
import { parseLiveActivityRegistration, parseNativePushRegistration } from '../nativePushRegistration';
import { DEFAULT_REMOTE_SETTINGS, parseRemoteAccessSettings } from '../remoteAccessSettings';
import type { StoredCredential } from '../webauthnPolicy';

/** Where the cockpit keeps machine-local state; `po sync` already writes its bundle here. */
export const STATE_DIRECTORY = 'web';
export const SETTINGS_FILE = 'remote-access.json';
export const CREDENTIALS_FILE = 'credentials.json';
export const TRUSTED_DEVICES_FILE = 'trusted-devices.json';
export const HUB_TRUST_FILE = 'hub-trust.json';

/** Share one borrowed authority across listener binds and hub generations. Never retry via legacy SQLite. */
export function federationAuthority(path: Path.Path, directory: string, open?: HubFederationPlatform['openAuthority']) {
  const databaseFile = path.join(directory, 'federation.sqlite');
  if (!open) return { databaseFile, openAuthority: undefined };
  let pending: ReturnType<typeof open> | undefined;
  return { databaseFile, openAuthority: () => (pending ??= open(databaseFile)) };
}

export function parseHubTrust(raw: string | undefined, notice?: (message: string) => void): HubTrustState {
  try {
    if (raw === undefined) return { pins: [], usedProofs: [] };
    const state = JSON.parse(raw) as HubTrustState;
    if (
      !federationEnrollmentGeneration(state.enrollmentGeneration) ||
      (state.removedEnrollments !== undefined &&
        (!Array.isArray(state.removedEnrollments) ||
          !state.removedEnrollments.every(
            (row) => isPrincipal(row) && !!federationEnrollmentGeneration(row.generation),
          ))) ||
      (state.hostId !== undefined &&
        (typeof state.hostId !== 'string' ||
          !state.hostId ||
          typeof state.publicKey !== 'string' ||
          !STORED_KEY.test(state.publicKey))) ||
      (state.ownerNetworkId !== undefined && (typeof state.ownerNetworkId !== 'string' || !state.ownerNetworkId)) ||
      (state.issuers !== undefined &&
        (!Array.isArray(state.issuers) ||
          !state.issuers.every(
            (pin) =>
              typeof pin.issuer === 'string' && pin.issuer.startsWith('https://') && Array.isArray(pin.jwks?.keys),
          ))) ||
      !Array.isArray(state.pins) ||
      !Array.isArray(state.usedProofs) ||
      !state.usedProofs.every((s) => typeof s === 'string') ||
      (state.owner !== undefined && !isPrincipal(state.owner)) ||
      (state.unlinkedOwner !== undefined && !isPrincipal(state.unlinkedOwner)) ||
      !state.pins.every(
        (p) =>
          (p.pairingId === undefined || (typeof p.pairingId === 'string' && !!p.pairingId)) &&
          (p.trustedDeviceId === undefined || (typeof p.trustedDeviceId === 'string' && !!p.trustedDeviceId)) &&
          isPrincipal(p.person) &&
          typeof p.deviceKeyId === 'string' &&
          /^[A-Za-z0-9_-]{1,128}$/.test(p.deviceKeyId) &&
          typeof p.publicKey === 'string' &&
          STORED_KEY.test(p.publicKey) &&
          Number.isSafeInteger(p.revocationEpoch) &&
          p.revocationEpoch >= 0 &&
          (p.source === 'qr' || p.source === 'approval'),
      )
    )
      throw new Error('Invalid hub trust');
    return state;
  } catch {
    notice?.('Invalid hub trust data; local QR repair is required.');
    // A corrupt trust file never restores authority. Local QR repair is required.
    return { pins: [], usedProofs: [] };
  }
}

export function nativePushEnrollmentRemoved(record: TrustedDeviceRecord, state: HubTrustState): boolean {
  const binding = record.nativePushEnrollment ?? (record.person && { ...record.person, generation: 1 });
  return (
    !!binding &&
    !!state.removedEnrollments?.some(
      (row) => row.issuer === binding.issuer && row.subject === binding.subject && row.generation >= binding.generation,
    )
  );
}

function isPrincipal(value: unknown): value is FederationPrincipal {
  if (!value || typeof value !== 'object') return false;
  const person = value as FederationPrincipal;
  return (
    typeof person.issuer === 'string' &&
    person.issuer.length > 0 &&
    typeof person.subject === 'string' &&
    person.subject.length > 0
  );
}

const TRUSTED_DEVICE_PLATFORMS: readonly string[] = ['ios', 'android'];
const STORED_ID = /^[A-Za-z0-9_-]{1,64}$/u;
const STORED_KEY = /^[A-Za-z0-9_-]{1,512}$/u;
const MAX_STORED_LABEL = 200;
export const DIRECTORY_MODE = 0o700;
export const FILE_MODE = 0o600;
/** Any bit set for group or other; a state file readable by another account is worth repairing. */
export const LOOSE_MODE_MASK = 0o077;

export interface RemoteAccessStoreOptions {
  readonly path: Path.Path;
  /** Overridden by --state-dir and by tests; the default is ~/.po/web. */
  stateDir?: string;
  /** Host-admitted home directory, required when stateDir is absent. */
  homeDirectory?: string;
  /** Host-admitted environment, read for PO_HOME when stateDir is absent. */
  environment?: Readonly<Record<string, string | undefined>>;
  /** Host process capabilities for inspecting and tightening POSIX modes on existing files. */
  readonly hostProcess?: Pick<PoHostProcessService, 'fileMode' | 'setFileMode'>;
  onNotice?: (message: string) => void;
}

export function defaultRemoteStateDir(
  path: Path.Path,
  homeDir: string,
  environment: Readonly<Record<string, string | undefined>> = {},
): string {
  return path.join(poHomeDirectory(homeDir, environment, path), STATE_DIRECTORY);
}

/** Whether a file mode lets another account read the file. */
export function isLooseMode(mode: number): boolean {
  return (mode & LOOSE_MODE_MASK) !== 0;
}

/** Whether one parsed entry is a complete trusted-device record; anything else is dropped. */
function isTrustedDeviceRecord(value: unknown): value is TrustedDeviceRecord {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.id === 'string' &&
    STORED_ID.test(record.id) &&
    typeof record.identityPublicKey === 'string' &&
    STORED_KEY.test(record.identityPublicKey) &&
    typeof record.stepUpPublicKey === 'string' &&
    STORED_KEY.test(record.stepUpPublicKey) &&
    record.identityPublicKey !== record.stepUpPublicKey &&
    typeof record.label === 'string' &&
    record.label.length <= MAX_STORED_LABEL &&
    typeof record.platform === 'string' &&
    TRUSTED_DEVICE_PLATFORMS.includes(record.platform) &&
    Number.isFinite(record.createdAt) &&
    Number.isFinite(record.lastSeenAt) &&
    (record.liveActivityEnrollment === undefined ||
      (isPrincipal(record.liveActivityEnrollment) &&
        'generation' in record.liveActivityEnrollment &&
        Number.isSafeInteger(record.liveActivityEnrollment.generation) &&
        Number(record.liveActivityEnrollment.generation) > 0)) &&
    (record.nativePushEnrollment === undefined ||
      (isPrincipal(record.nativePushEnrollment) &&
        'generation' in record.nativePushEnrollment &&
        Number.isSafeInteger(record.nativePushEnrollment.generation) &&
        Number(record.nativePushEnrollment.generation) > 0)) &&
    ((record.person === undefined && record.accountDeviceKeyId === undefined) ||
      (isPrincipal(record.person) &&
        typeof record.accountDeviceKeyId === 'string' &&
        /^[A-Za-z0-9_-]{1,128}$/.test(record.accountDeviceKeyId))) &&
    (record.tailcatNodeKey === undefined ||
      (typeof record.tailcatNodeKey === 'string' && /^nodekey:[0-9a-f]{64}$/u.test(record.tailcatNodeKey)))
  );
}

export function parseSettingsFile(
  raw: string,
  settingsPath: string,
  notice: (message: string) => void,
): RemoteAccessSettings {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // Left in place rather than rewritten: silently overwriting a file
    // somebody hand-edited is worse than ignoring it for this run.
    notice(`remote access settings at ${settingsPath} are not valid JSON; using defaults`);
    return DEFAULT_REMOTE_SETTINGS;
  }
  const outcome = parseRemoteAccessSettings(parsed);
  for (const warning of outcome.warnings) notice(`remote access settings: ${warning}`);
  return outcome.settings;
}

function isStoredCredentialRecord(value: unknown): value is StoredCredential {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as StoredCredential;
  return (
    typeof record.id === 'string' &&
    !!record.id &&
    typeof record.credentialId === 'string' &&
    !!record.credentialId &&
    typeof record.publicKey === 'string' &&
    !!record.publicKey &&
    Number.isSafeInteger(record.counter) &&
    record.counter >= 0 &&
    Array.isArray(record.transports) &&
    record.transports.every((item) => typeof item === 'string') &&
    typeof record.label === 'string' &&
    record.label.length <= MAX_STORED_LABEL &&
    Number.isFinite(record.createdAt) &&
    Number.isFinite(record.lastUsedAt) &&
    (record.account === undefined ||
      (isPrincipal(record.account) && typeof record.account.org === 'string' && !!record.account.org))
  );
}

export function parseCredentialsFile(
  raw: string,
  credentialsPath: string,
  notice: (message: string) => void,
): StoredCredential[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((entry): entry is StoredCredential => {
      if (isStoredCredentialRecord(entry)) return true;
      // Never strip malformed membership and restore the same key as an unnamed device.
      notice(`dropped an invalid passkey record from ${credentialsPath}`);
      return false;
    });
  } catch {
    // Fails closed: a half-readable credential file means enrolling again,
    // not guessing which entries survived.
    notice(`registered passkeys at ${credentialsPath} are not valid JSON; none will load`);
    return [];
  }
}

export function parseTrustedDevicesFile(
  raw: string,
  trustedDevicesPath: string,
  notice: (message: string) => void,
): TrustedDeviceRecord[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // Fails closed like passkeys: a device signs in only from a record read whole.
    notice(`trusted devices at ${trustedDevicesPath} are not valid JSON; none will load`);
    return [];
  }
  if (!Array.isArray(parsed)) {
    notice(`trusted devices at ${trustedDevicesPath} are not a list; none will load`);
    return [];
  }
  const loaded: TrustedDeviceRecord[] = [];
  for (const entry of parsed) {
    if (!isTrustedDeviceRecord(entry) || loaded.some((held) => held.id === entry.id)) {
      notice(`dropped an invalid trusted device record from ${trustedDevicesPath}`);
      continue;
    }
    if (loaded.length >= TRUSTED_DEVICE_LIMIT) {
      notice(`dropped trusted devices beyond the limit of ${String(TRUSTED_DEVICE_LIMIT)} from ${trustedDevicesPath}`);
      break;
    }
    const nativePush = parseNativePushRegistration(entry.nativePush, entry.platform);
    const liveActivity = entry.platform === 'ios' ? parseLiveActivityRegistration(entry.liveActivity) : undefined;
    loaded.push({
      id: entry.id,
      identityPublicKey: entry.identityPublicKey,
      stepUpPublicKey: entry.stepUpPublicKey,
      label: entry.label,
      platform: entry.platform,
      createdAt: entry.createdAt,
      lastSeenAt: entry.lastSeenAt,
      ...(liveActivity === undefined ? {} : { liveActivity }),
      ...(entry.liveActivityEnrollment === undefined
        ? {}
        : { liveActivityEnrollment: { ...entry.liveActivityEnrollment } }),
      ...(nativePush === undefined ? {} : { nativePush }),
      ...(entry.nativePushEnrollment === undefined ? {} : { nativePushEnrollment: { ...entry.nativePushEnrollment } }),
      ...(entry.person === undefined
        ? {}
        : { person: { ...entry.person }, accountDeviceKeyId: entry.accountDeviceKeyId }),
      ...(entry.tailcatNodeKey === undefined ? {} : { tailcatNodeKey: entry.tailcatNodeKey }),
    });
  }
  return loaded;
}

export function serializeStateFile(body: unknown): string {
  return `${JSON.stringify(body, undefined, 2)}\n`;
}
