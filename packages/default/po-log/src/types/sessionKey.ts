/**
 * Client-only 32-bit FNV-1a session telemetry key matcher.
 *
 * Mirrors `hashIdentifier` + `MAX_ATTRIBUTE_STRING_LENGTH` (128) in
 * `packages/tooling/po-logsink/src/telemetry/core/sanitize.ts`. Used solely at render time
 * to label a host's live sessions beside their exported telemetry hash; raw session IDs
 * are never transmitted or logged.
 */

const MAX_ATTRIBUTE_STRING_LENGTH = 128;
const LEADING_HOST_UUID_PREFIX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:(.+)$/iu;

export interface LiveSessionCandidate {
  readonly id: string;
  readonly name: string;
  readonly workspace?: string;
  readonly status?: string;
}

export type SessionKeyResolution =
  | { readonly kind: 'match'; readonly key: string; readonly session: LiveSessionCandidate }
  | { readonly kind: 'collision'; readonly key: string; readonly count: number }
  | { readonly kind: 'unmatched'; readonly key: string };

/** Strips only a validated leading UUID host prefix (`<uuid>:<localSessionId>`). */
export function stripHostPrefix(sessionId: string): string {
  const match = LEADING_HOST_UUID_PREFIX.exec(sessionId);
  return match?.[1] ?? sessionId;
}

/** Pure FNV-1a hash matching `sanitizeTelemetryAttributes({ 'po.session.id': id })`. */
export function hashSessionIdentifier(value: string): string {
  let hash = 2166136261;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return `id_${(hash >>> 0).toString(16).padStart(8, '0')}`;
}

/**
 * Computes the telemetry key for a live session ID on the current host.
 * Returns `undefined` for empty or overlength (>128 char) IDs, matching the server sanitizer.
 */
export function sessionTelemetryKey(sessionId: string): string | undefined {
  const localId = stripHostPrefix(sessionId);
  if (localId.length === 0 || localId.length > MAX_ATTRIBUTE_STRING_LENGTH) return undefined;
  return hashSessionIdentifier(localId);
}

/** Indexes a host's live sessions by their 32-bit telemetry key, flagging hash collisions honestly. */
export function indexLiveSessionKeys(
  sessions: readonly LiveSessionCandidate[],
): ReadonlyMap<string, SessionKeyResolution> {
  const grouped = new Map<string, LiveSessionCandidate[]>();
  for (const session of sessions) {
    const key = sessionTelemetryKey(session.id);
    if (key === undefined) continue;
    const list = grouped.get(key) ?? [];
    list.push(session);
    grouped.set(key, list);
  }

  const resolved = new Map<string, SessionKeyResolution>();
  for (const [key, list] of grouped.entries()) {
    if (list.length === 1) {
      resolved.set(key, { kind: 'match', key, session: list[0]! });
    } else {
      resolved.set(key, { kind: 'collision', key, count: list.length });
    }
  }
  return resolved;
}

export function resolveSessionKey(key: string, index: ReadonlyMap<string, SessionKeyResolution>): SessionKeyResolution {
  return index.get(key) ?? { kind: 'unmatched', key };
}

/**
 * Returns the quick-filter target for the active session ONLY when it is valid,
 * present on the current host, and uniquely matched (zero hash collisions).
 */
export function resolveActiveSessionQuickFilter(
  activeSessionId: string | undefined,
  index: ReadonlyMap<string, SessionKeyResolution>,
): { readonly key: string; readonly name: string } | undefined {
  if (activeSessionId === undefined || activeSessionId === '') return undefined;
  const key = sessionTelemetryKey(activeSessionId);
  if (key === undefined) return undefined;
  const match = index.get(key);
  if (match === undefined || match.kind !== 'match') return undefined;
  return { key, name: match.session.name };
}
