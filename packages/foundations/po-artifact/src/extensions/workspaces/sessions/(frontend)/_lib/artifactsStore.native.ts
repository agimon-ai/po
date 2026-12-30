import { defineHostStore, defineSessionStore } from '@agimon-ai/po-core/native';
import type { FileLayout } from '@agimon-ai/po-native-components';

import { artifactsChannelType } from '../../../../../types/artifacts';
import {
  artifactActionKey,
  parseArtifactSnapshot,
  type ArtifactItem,
  type ArtifactMoveNotice,
  type ArtifactScope,
  type ArtifactsSession,
  type ArtifactView,
  type PendingArtifactMove,
} from './apiContracts';
import { artifactStatus, sortedArtifacts, type ArtifactSeenRecord } from './artifactView';

/** Shared across browser mounts, in memory only until the native app restarts. */
export const artifactLayout = defineHostStore<FileLayout>('tree');

export type { ArtifactsSession };

export const artifacts = defineSessionStore<ArtifactsSession>({ items: [], loaded: false });

export const artifactsChannel = artifacts.channel<ArtifactView>({
  channel: artifactsChannelType,
  parse: parseArtifactSnapshot,
  reduce: (_current, snapshot) => ({ ...snapshot, items: sortedArtifacts(snapshot.items), loaded: true }),
});

export const artifactMoveNotice = defineSessionStore<ArtifactMoveNotice | null>(null);

/** Tracks in-flight Move-to-Space requests per [scope, path] to prevent duplicate submissions across list and detail. */
export const artifactPendingMoves = defineSessionStore<Readonly<Record<string, PendingArtifactMove>>>({});

export function setArtifactMovePending(
  sessionId: string,
  scope: ArtifactScope,
  path: string,
  space: string | undefined,
): void {
  const key = artifactActionKey(scope, path);
  artifactPendingMoves.update(sessionId, (current) => {
    if (space === undefined) {
      if (!(key in current)) return current;
      const { [key]: _removed, ...rest } = current;
      return rest;
    }
    return { ...current, [key]: { space } };
  });
}
/** An idle library remains reachable, without marking it as background work. */
export const artifactActivitySource = {
  subscribe: (listener: () => void) => {
    const subscription = artifacts.store.subscribe(listener);
    return () => subscription.unsubscribe();
  },
  isActive: () => false,
};

/** Files remembered per session; the earliest opened is forgotten first and then reads by the baseline. */
const SEEN_PATH_LIMIT = 1000;

/**
 * What the person has seen, per session, as the web store records it.
 *
 * ponytail: in memory only, like the layout. After an app restart the first list
 * re-seeds the baseline, so files made while the app was closed read as seen.
 * Persist through the host's storage if people notice.
 */
export const artifactSeen = defineHostStore<Readonly<Record<string, ArtifactSeenRecord>>>({});

function firstRecord(sessionId: string): ArtifactSeenRecord | undefined {
  const snapshot = artifacts.select(artifacts.store.state, sessionId);
  if (!snapshot.loaded || snapshot.errorState !== undefined) return undefined;
  return { baseline: Math.max(0, ...snapshot.items.map((item) => item.modifiedAt)), seen: {} };
}

function updateSeen(sessionId: string, update: (record: ArtifactSeenRecord) => ArtifactSeenRecord): void {
  const current = artifactSeen.store.state[sessionId] ?? firstRecord(sessionId);
  if (current === undefined) return;
  const next = update(current);
  if (next !== current || artifactSeen.store.state[sessionId] === undefined)
    artifactSeen.update((records) => ({ ...records, [sessionId]: next }));
}

export function markArtifactViewed(sessionId: string, item: Pick<ArtifactItem, 'path' | 'modifiedAt'>): void {
  updateSeen(sessionId, (record) => {
    if (record.seen[item.path] === item.modifiedAt) return record;
    const others = Object.entries(record.seen).filter(([path]) => path !== item.path);
    return {
      ...record,
      seen: Object.fromEntries([...others, [item.path, item.modifiedAt] as const].slice(-SEEN_PATH_LIMIT)),
    };
  });
}

export function markAllArtifactsViewed(sessionId: string, items: readonly ArtifactItem[]): void {
  updateSeen(sessionId, () => ({ baseline: Math.max(0, ...items.map((item) => item.modifiedAt)), seen: {} }));
}

/** Files the person has not opened yet or that changed since: New plus Edited. */
export function unviewedArtifactCount(sessionId: string | null): number {
  if (sessionId === null) return 0;
  const record = artifactSeen.store.state[sessionId];
  return artifacts
    .select(artifacts.store.state, sessionId)
    .items.filter((item) => artifactStatus(item, record) !== 'viewed').length;
}

// The first list for a session sets its baseline, so a batch made before the face opens still reads New.
artifacts.store.subscribe(() => {
  for (const sessionId of Object.keys(artifacts.store.state))
    if (artifactSeen.store.state[sessionId] === undefined) updateSeen(sessionId, (record) => record);
});
