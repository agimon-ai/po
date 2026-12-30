import { poHomeDirectory } from '@agimon-ai/po-core/piSettings';
import type { Path } from 'effect';

export const PEER_CONFIG_VERSION = 1;
const PEER_CONFIG_FILE = 'peers.json';
export const PEER_ROUTE = '/api/plugins/session-peer/inbox';
export const PEER_CONTROL_ROUTE = '/api/plugins/session-peer/control';
export const PEER_HEADER = 'x-po-session-peer';
export const TIMESTAMP_HEADER = 'x-po-session-timestamp';
export const SIGNATURE_HEADER = 'x-po-session-signature';
export const MAX_CLOCK_SKEW_MS = 5 * 60_000;
const MAX_REPLAY_ENTRIES = 10_000;

export interface SessionPeer {
  readonly hostId: string;
  readonly url: string;
  readonly secret: string;
  readonly linkGeneration?: string;
  readonly urlGeneration?: number;
  /** Explicit remote durable-message targets. Empty means no delivery grant. */
  readonly allowedSessionIds: readonly string[];
  /** Explicit remote Voice media targets. Empty means no media grant. */
  readonly allowedVoiceSessionIds: readonly string[];
}

export interface SessionPeerConfig {
  readonly version: typeof PEER_CONFIG_VERSION;
  readonly hostId: string;
  readonly peers: readonly SessionPeer[];
  readonly self?: { readonly urlGeneration: number; readonly announcedUrl?: string };
  readonly revoked?: readonly { readonly hostId: string; readonly linkGeneration: string }[];
}

export interface SessionPeerReplayGuardAsync {
  admitResult(request: Request, now?: number): Promise<'accepted' | 'replayed' | 'capacity_exceeded'>;
  admit(request: Request, now?: number): Promise<boolean>;
}

export function validId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(value);
}

function peerOf(value: unknown): SessionPeer | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (!validId(record.hostId) || typeof record.url !== 'string' || typeof record.secret !== 'string') return undefined;
  if (record.linkGeneration !== undefined && !validId(record.linkGeneration)) return undefined;
  if (
    record.urlGeneration !== undefined &&
    (!Number.isSafeInteger(record.urlGeneration) || Number(record.urlGeneration) < 0)
  )
    return undefined;
  let url: URL;
  try {
    url = new URL(record.url);
  } catch {
    return undefined;
  }
  if (url.protocol !== 'https:' || url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '')
    return undefined;
  const allowedSessionIds =
    Array.isArray(record.allowedSessionIds) && record.allowedSessionIds.every(validId)
      ? record.allowedSessionIds
      : undefined;
  const allowedVoiceSessionIds =
    Array.isArray(record.allowedVoiceSessionIds) && record.allowedVoiceSessionIds.every(validId)
      ? record.allowedVoiceSessionIds
      : [];
  if (allowedSessionIds === undefined || record.secret.length < 32) return undefined;
  return {
    hostId: record.hostId,
    url: url.toString(),
    secret: record.secret,
    ...(validId(record.linkGeneration) ? { linkGeneration: record.linkGeneration } : {}),
    ...(Number.isSafeInteger(record.urlGeneration) && Number(record.urlGeneration) >= 0
      ? { urlGeneration: Number(record.urlGeneration) }
      : {}),
    allowedSessionIds,
    allowedVoiceSessionIds,
  };
}

export function sessionPeerConfigPath(
  path: Path.Path,
  homeDirectory: string,
  environment: Readonly<Record<string, string | undefined>> = {},
): string {
  return path.join(poHomeDirectory(homeDirectory, environment, path), 'session', PEER_CONFIG_FILE);
}

/** Group or other permission bits on the peer config make it untrusted. */
export function peerConfigModeIsPrivate(mode: number): boolean {
  return (mode & 0o077) === 0;
}

/** Validates peer config text. Invalid config fails closed. */
export function parseSessionPeerConfig(text: string): SessionPeerConfig | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined;
  const record = parsed as Record<string, unknown>;
  if (record.version !== PEER_CONFIG_VERSION || !validId(record.hostId) || !Array.isArray(record.peers))
    return undefined;
  const peers = record.peers.map(peerOf);
  if (peers.some((peer) => peer === undefined)) return undefined;
  const resolved = peers as SessionPeer[];
  if (
    new Set(resolved.map((peer) => peer.hostId)).size !== resolved.length ||
    resolved.some((peer) => peer.hostId === record.hostId)
  )
    return undefined;
  const revoked = record.revoked === undefined ? [] : record.revoked;
  if (
    !Array.isArray(revoked) ||
    !revoked.every((item: unknown) => {
      if (typeof item !== 'object' || item === null) return false;
      const entry = item as Record<string, unknown>;
      return validId(entry.hostId) && validId(entry.linkGeneration);
    })
  )
    return undefined;
  let self: SessionPeerConfig['self'];
  if (record.self !== undefined) {
    const candidate = record.self as Record<string, unknown> | null;
    if (
      !candidate ||
      !Number.isSafeInteger(candidate.urlGeneration) ||
      Number(candidate.urlGeneration) < 0 ||
      (candidate.announcedUrl !== undefined && typeof candidate.announcedUrl !== 'string')
    )
      return undefined;
    self = {
      urlGeneration: Number(candidate.urlGeneration),
      ...(typeof candidate.announcedUrl === 'string' ? { announcedUrl: candidate.announcedUrl } : {}),
    };
  }
  return {
    version: PEER_CONFIG_VERSION,
    hostId: record.hostId,
    peers: resolved.filter(
      (peer) => !revoked.some((entry) => entry.hostId === peer.hostId && entry.linkGeneration === peer.linkGeneration),
    ),
    ...(record.revoked === undefined ? {} : { revoked }),
    ...(self === undefined ? {} : { self }),
  };
}

export function peerRequestSignature(request: Request): string | null {
  return request.headers.get(SIGNATURE_HEADER);
}

export function peerReplayExpiry(now: number): number {
  return now + MAX_CLOCK_SKEW_MS;
}

export function peerReplayOverflow(total: number): number {
  return total > MAX_REPLAY_ENTRIES ? total - MAX_REPLAY_ENTRIES : 0;
}
