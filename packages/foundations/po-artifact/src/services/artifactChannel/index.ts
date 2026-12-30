import type { PoHubChannel } from '@agimon-ai/po-core/hubChannel';
import type { Path } from 'effect';

import { artifactsChannelType, type ArtifactSnapshot } from '../../types/artifacts';
import { artifactRoot } from '../artifactFiles';
import type { ArtifactStorage } from '../artifacts/type';
import { listSessionArtifacts } from '../artifactSession';

function itemsOf(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.every(
      (item) =>
        typeof item === 'object' &&
        item !== null &&
        typeof item.path === 'string' &&
        typeof item.name === 'string' &&
        typeof item.size === 'number' &&
        Number.isFinite(item.size) &&
        typeof item.modifiedAt === 'number' &&
        Number.isFinite(item.modifiedAt),
    )
  );
}

function snapshotOf(value: unknown): value is ArtifactSnapshot {
  if (typeof value !== 'object' || value === null) return false;
  const snapshot = value as Partial<ArtifactSnapshot>;
  return (
    itemsOf(snapshot.items) &&
    (snapshot.spaces === undefined ||
      (Array.isArray(snapshot.spaces) &&
        snapshot.spaces.every((space) => typeof space?.id === 'string' && typeof space.label === 'string'))) &&
    (snapshot.error === undefined || typeof snapshot.error === 'string') &&
    (snapshot.temporaryRoot === undefined || typeof snapshot.temporaryRoot === 'string')
  );
}

export function createArtifactsChannel(path: Path.Path, context?: { root?: ArtifactStorage }): PoHubChannel {
  const storage = context?.root;
  return {
    frameType: artifactsChannelType,
    start(host) {
      const sessions = new Map<string, { snapshot?: ArtifactSnapshot; unsubscribe: () => void }>();
      function release(sessionId: string) {
        const state = sessions.get(sessionId);
        sessions.delete(sessionId);
        state?.unsubscribe();
      }
      return {
        payloadFor(scope) {
          return sessions.get(scope.sessionId)?.snapshot;
        },
        viewerChanged(scope, active) {
          if (!active) return release(scope.sessionId);
          if (sessions.has(scope.sessionId)) return;
          const state: { snapshot?: ArtifactSnapshot; unsubscribe: () => void } = { unsubscribe: () => undefined };
          sessions.set(scope.sessionId, state);
          let seed: AbortController | undefined;
          const unsubscribe = host.directEvents.subscribe(artifactsChannelType, scope.sessionId, (snapshot) => {
            if (!snapshotOf(snapshot) || sessions.get(scope.sessionId) !== state) return;
            seed?.abort();
            state.snapshot = snapshot;
            host.publish(scope.sessionId, snapshot);
          });
          const demand = storage?.listDemand?.acquire(scope.sessionId);
          state.unsubscribe = () => {
            seed?.abort();
            unsubscribe();
            demand?.release();
          };
          // Live activities include Space capabilities in their own first frame. Do not walk twice.
          if (demand?.live) return;
          seed = new AbortController();
          const { signal } = seed;
          void (async () => {
            let snapshot: ArtifactSnapshot;
            try {
              snapshot = {
                ...(await listSessionArtifacts(
                  path,
                  artifactRoot(path, scope.sessionId, scope.environment ?? {}, host.homeDirectory),
                  storage,
                  signal,
                )),
                ...(scope.environment?.PO_SESSION_TEMP_DIR
                  ? { temporaryRoot: scope.environment.PO_SESSION_TEMP_DIR }
                  : {}),
              };
            } catch (error) {
              snapshot = {
                items: [],
                error: error instanceof Error ? error.message : 'The artifact folder could not be read.',
              };
            }
            // A live session event wins over the earlier seed read.
            if (sessions.get(scope.sessionId) !== state || state.snapshot !== undefined) return;
            state.snapshot = snapshot;
            host.publish(scope.sessionId, snapshot);
          })();
        },
        sessionRemoved: release,
        close() {
          for (const state of sessions.values()) state.unsubscribe();
          sessions.clear();
        },
      };
    },
  };
}
