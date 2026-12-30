import {
  parseHomeSnapshot,
  HOME_PAGE_LIMIT,
  type HomeQuery,
  type HomeSnapshot,
} from '@agimon-ai/po-core/sessionProtocol';

import { verifiedOutboxDestination, type OutboxItem } from '../stores/offlineOutboxStore';

export type HomeReadStatus = 'initial' | 'loading' | 'pending' | 'success' | 'error' | 'full';

export interface HomeReadSnapshotState {
  status: HomeReadStatus;
  loading: boolean;
  stale?: boolean;
  updatedAt?: number;
  cacheReadyMs?: number;
  revision?: number;
  snapshot?: HomeSnapshot;
  error?: string;
  query?: string;
}

export interface CachedHomeEntry {
  snapshot: HomeSnapshot;
  savedAt: number;
  query: string;
  revision?: number;
}

/** Platform-neutral storage port implemented by Web IndexedDB and Native Expo SQLite. */
export interface HomeCacheStorage {
  read(key: string): Promise<CachedHomeEntry | undefined>;
  write(key: string, entry: CachedHomeEntry): Promise<void>;
  purgeHost(hostId: string): Promise<void>;
  purgeAll(): Promise<void>;
}

export const HOME_CACHE_SOFT_TTL_MS = 60_000;
export const HOME_CACHE_HARD_EXPIRY_MS = 24 * 60 * 60 * 1000;
export const HOME_CACHE_MAX_BYTES = 64 * 1024;

/** Deduplicates and sorts host slots so display reordering never restarts Home reads. */
export function normalizeHostSlots(hostIds: readonly (string | undefined)[]): string[] {
  return [...new Set(hostIds.map((id) => id ?? ''))].sort();
}

export function homeCacheKey(authorityKey: string, hostId: string, query: string): string {
  return JSON.stringify([authorityKey, hostId, query]);
}

export interface HomeScope {
  authorityKey: string;
  hostId: string;
}

export function homeQueryKey({ source, workspaceId }: HomeQuery, scope?: HomeScope): string {
  const filter = JSON.stringify([source, workspaceId]);
  return scope ? homeCacheKey(scope.authorityKey, scope.hostId, filter) : filter;
}

function jsonBytes(value: unknown): number {
  try {
    return new TextEncoder().encode(JSON.stringify(value)).byteLength;
  } catch {
    // IndexedDB also accepts cyclic objects and BigInts, unlike JSON.
    return Infinity;
  }
}

function matchesHomeQuery(query: string, page: HomeSnapshot): boolean {
  if (typeof query !== 'string' || !query) return false;
  if (!query.startsWith('[')) return true; // Opaque keys carry no filter metadata.
  try {
    const key = JSON.parse(query);
    if (!Array.isArray(key)) return false;
    const filter = key.length === 3 ? JSON.parse(key[2]) : key;
    if (!Array.isArray(filter) || filter.length !== 2 || !filter.every((id) => id === null || typeof id === 'string'))
      return false;
    const [source, workspaceId] = filter;
    const matches = (row: { source: string; workspaceId?: string }) =>
      (source === null || row.source === source) && (workspaceId === null || row.workspaceId === workspaceId);
    return page.sources.every(matches) && page.items.every(matches) && (page.recent?.every(matches) ?? true);
  } catch {
    return false;
  }
}

/** Keep a resumable first page. Never truncate coverage or change host totals. */
export function projectHomeCacheEntry(entry: CachedHomeEntry): CachedHomeEntry | undefined {
  if (!Array.isArray(entry?.snapshot?.items) || !Number.isFinite(entry.savedAt)) return undefined;
  const { snapshot, savedAt, query, revision } = entry;
  const page = parseHomeSnapshot({ ...snapshot, items: snapshot.items.slice(0, HOME_PAGE_LIMIT) });
  if (!page || !matchesHomeQuery(query, page)) return undefined;
  if (snapshot.items.length > page.items.length) page.nextOffset = page.items.length;
  const projected = { snapshot: page, savedAt, query, revision };
  if (jsonBytes(projected) <= HOME_CACHE_MAX_BYTES) return projected;
  delete page.recent;
  let remaining =
    HOME_CACHE_MAX_BYTES - jsonBytes({ ...projected, snapshot: { ...page, items: [], nextOffset: HOME_PAGE_LIMIT } });
  for (const [index, item] of page.items.entries()) {
    remaining -= jsonBytes(item) + (index ? 1 : 0);
    if (remaining < 0) {
      if (!index) return undefined;
      page.items.length = index;
      page.nextOffset = index;
      break;
    }
  }
  return jsonBytes(projected) <= HOME_CACHE_MAX_BYTES ? projected : undefined;
}

/** Host totals include unseen pages. Session counts cover loaded decisions only. */
export function homeCounts(snapshot: HomeSnapshot, verifiedQueuedLocalPrompts: number) {
  const sessions = new Set<string>();
  for (const item of snapshot.items) {
    if (item.kind === 'decision') sessions.add(JSON.stringify([item.workspaceId, item.sessionId]));
  }
  return {
    decisions: snapshot.counts.decision,
    affectedSessions: sessions.size,
    queuedLocalPrompts: verifiedQueuedLocalPrompts,
  };
}

export function isCachedHomeExpired(
  entry: CachedHomeEntry,
  now: number,
  hardExpiryMs = HOME_CACHE_HARD_EXPIRY_MS,
): boolean {
  return !Number.isFinite(entry?.savedAt) || now - entry.savedAt >= hardExpiryMs || entry.savedAt > now + 60_000;
}

export function isCachedHomeFresh(entry: CachedHomeEntry, now: number, softTtlMs = HOME_CACHE_SOFT_TTL_MS): boolean {
  return !isCachedHomeExpired(entry, now) && now - entry.savedAt <= softTtlMs;
}

export function mergeHomeSnapshotPage(
  previous: HomeSnapshot | undefined,
  next: HomeSnapshot,
  append: boolean,
): HomeSnapshot {
  if (!append || !previous) return next;
  const items = new Map(previous.items.map((item) => [JSON.stringify([item.source, item.workspaceId, item.id]), item]));
  for (const item of next.items) items.set(JSON.stringify([item.source, item.workspaceId, item.id]), item);
  return { ...next, items: [...items.values()] };
}

export function transitionHomeLoading(
  previous: HomeReadSnapshotState | undefined,
  query?: string,
): HomeReadSnapshotState {
  const keepSnapshot = previous?.snapshot !== undefined && (query === undefined || previous.query === query);
  return {
    ...(keepSnapshot ? previous : {}),
    status: keepSnapshot ? 'pending' : 'loading',
    loading: true,
    error: undefined,
    ...(query === undefined ? {} : { query }),
    snapshot: keepSnapshot ? previous.snapshot : undefined,
  };
}

export function transitionHomeSuccess(
  previous: HomeReadSnapshotState | undefined,
  snapshot: HomeSnapshot,
  options: { query?: string; append?: boolean; now?: number; revision?: number } = {},
): HomeReadSnapshotState {
  const merged = mergeHomeSnapshotPage(previous?.snapshot, snapshot, options.append === true);
  return {
    status: merged.nextOffset === undefined ? 'full' : 'success',
    loading: false,
    stale: false,
    updatedAt: options.now ?? Date.now(),
    ...(options.revision === undefined ? {} : { revision: options.revision }),
    ...(options.query === undefined ? {} : { query: options.query }),
    snapshot: merged,
  };
}

export function transitionHomeError(
  previous: HomeReadSnapshotState | undefined,
  error: string | undefined,
): HomeReadSnapshotState {
  const hasSnapshot = previous?.snapshot !== undefined;
  return {
    ...(previous ?? { status: 'initial', loading: false }),
    status: error === undefined ? (hasSnapshot ? 'success' : 'initial') : 'error',
    loading: false,
    ...(hasSnapshot ? { stale: true } : {}),
    ...(error === undefined ? { error: undefined } : { error }),
  };
}

/** Hydrates a cached Home entry only if no live revision has already arrived. */
export function hydrateHomeFromCache(
  current: HomeReadSnapshotState | undefined,
  cached: CachedHomeEntry,
  now = Date.now(),
): HomeReadSnapshotState | undefined {
  if (isCachedHomeExpired(cached, now) || jsonBytes(cached) > HOME_CACHE_MAX_BYTES) return undefined;
  if (current?.query !== undefined && current.query !== cached.query) return undefined;
  const snapshot = parseHomeSnapshot(cached.snapshot);
  if (!snapshot || !matchesHomeQuery(cached.query, snapshot)) return undefined;
  if (cached.revision !== undefined && (!Number.isSafeInteger(cached.revision) || cached.revision < 0))
    return undefined;
  if (current?.snapshot !== undefined && (current.stale === false || (current.updatedAt ?? 0) >= cached.savedAt))
    return undefined;
  if (current?.revision !== undefined && cached.revision !== undefined && cached.revision <= current.revision) {
    return undefined;
  }
  return {
    status: snapshot.nextOffset === undefined ? 'full' : 'success',
    loading: current?.loading ?? false,
    stale: true,
    updatedAt: cached.savedAt,
    query: cached.query,
    ...(cached.revision === undefined ? {} : { revision: cached.revision }),
    snapshot,
  };
}

/** Cache failures never own the live read. Only first pages can seed a cold launch. */
export async function saveHomePage(storage: HomeCacheStorage, query: string, snapshot: HomeSnapshot): Promise<void> {
  try {
    const entry = projectHomeCacheEntry({ query, snapshot, savedAt: Date.now() });
    if (entry) await storage.write(query, entry);
  } catch {
    // Quota and private-mode failures leave the live result intact.
  }
}

export async function readHomePage(storage: HomeCacheStorage, query: string): Promise<CachedHomeEntry | undefined> {
  try {
    const entry = await storage.read(query);
    if (entry?.query !== query) return undefined;
    const hydrated = hydrateHomeFromCache(undefined, entry);
    if (hydrated?.snapshot)
      return { query, savedAt: entry.savedAt, revision: entry.revision, snapshot: hydrated.snapshot };
  } catch {
    // An unavailable cache is a miss.
  }
  return undefined;
}

export function verifiedHomeCounts(
  snapshot: HomeSnapshot,
  hostId: string,
  workspaceId: string | undefined,
  items: readonly OutboxItem[],
  admitted: (item: OutboxItem) => boolean,
  now = Date.now(),
) {
  const queued = new Set<string>();
  for (const item of items) {
    if (
      item.hostId === hostId &&
      item.authority === hostId &&
      item.destination === 'assistant' &&
      item.status === 'queued' &&
      item.deliveryState === 'pending' &&
      item.expiresAt > now &&
      item.hostAuthOwnerEpoch !== undefined &&
      (workspaceId === undefined || item.workspaceId === workspaceId) &&
      verifiedOutboxDestination(item) &&
      admitted(item)
    )
      queued.add(item.clientRequestId);
  }
  return homeCounts(snapshot, queued.size);
}
