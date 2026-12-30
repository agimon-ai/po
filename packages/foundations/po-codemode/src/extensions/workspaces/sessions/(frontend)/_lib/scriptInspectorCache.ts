import type { BackgroundScriptDetailFull } from '../../../../../types/backgroundScripts';

/** Maximum time a live snapshot remains usable offline without a fresh 200/304 response. */
export const LIVE_SNAPSHOT_FRESHNESS_MS = 600_000;

export interface CachedScriptSnapshot {
  readonly detail: BackgroundScriptDetailFull;
  readonly fetchedAt: number;
  readonly authGeneration: string;
}

/** Returns the epoch timestamp when a cached snapshot stops being usable offline. */
export function cachedSnapshotExpiryAt(cached: CachedScriptSnapshot): number {
  if (cached.detail.phase === 'terminal') {
    const expiresAt = cached.detail.script.expiresAt;
    if (expiresAt === undefined) return 0;
    const parsed = Date.parse(expiresAt);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return cached.fetchedAt + LIVE_SNAPSHOT_FRESHNESS_MS;
}

/**
 * Whether a previously fetched snapshot may still be shown during a transient
 * offline or 502/503 failure. Requires a defined, unchanged `authGeneration`
 * and finite freshness bounds (terminal: `expiresAt`, live: `fetchedAt + 10m`).
 */
export function isCachedSnapshotFresh(
  cached: CachedScriptSnapshot | null,
  authGeneration: string | undefined,
  now = Date.now(),
): cached is CachedScriptSnapshot {
  if (cached === null || authGeneration === undefined || cached.authGeneration !== authGeneration) return false;
  return cachedSnapshotExpiryAt(cached) > now;
}
