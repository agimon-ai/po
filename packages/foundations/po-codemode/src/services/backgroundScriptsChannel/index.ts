import type { PoHubChannel, PoHubChannelSource } from '@agimon-ai/po-core/hubChannel';

import { CODEMODE_BACKGROUND_TYPE } from '../../constants/backgroundScripts';
import type { BackgroundScriptsPayload } from '../../types/backgroundScripts';

function scriptsPayload(value: unknown): value is BackgroundScriptsPayload {
  return typeof value === 'object' && value !== null && Array.isArray((value as { scripts?: unknown }).scripts);
}

function pruneExpiredRecent(payload: BackgroundScriptsPayload, now = Date.now()): BackgroundScriptsPayload {
  if (!Array.isArray(payload.recent) || payload.recent.length === 0) return payload;
  const active = payload.recent.filter((entry) => Date.parse(entry.expiresAt) > now);
  return active.length === payload.recent.length ? payload : { ...payload, recent: active };
}

/** Relays each session's background-script snapshots, published on the direct event bus, to the page. */
export function createBackgroundScriptsChannel(): PoHubChannel {
  return {
    frameType: CODEMODE_BACKGROUND_TYPE,
    start(host) {
      let closed = false;
      const latest = new Map<string, BackgroundScriptsPayload>();
      const subscriptions = new Map<string, () => void>();
      const source: PoHubChannelSource = {
        payloadFor(scope) {
          const current = latest.get(scope.sessionId);
          return current === undefined ? undefined : pruneExpiredRecent(current);
        },
        sessionAdded(scope) {
          if (closed) return;
          subscriptions.get(scope.sessionId)?.();
          // Replay can synchronously publish and remove this session before subscribe returns.
          let unsubscribe: (() => void) | undefined;
          const release = () => unsubscribe?.();
          subscriptions.set(scope.sessionId, release);
          latest.delete(scope.sessionId);
          unsubscribe = host.directEvents.subscribe(
            CODEMODE_BACKGROUND_TYPE,
            scope.sessionId,
            (payload) => {
              if (subscriptions.get(scope.sessionId) !== release || !scriptsPayload(payload)) return;
              latest.set(scope.sessionId, payload);
              host.publish(scope.sessionId, payload);
            },
            { replayLatest: true },
          );
          if (subscriptions.get(scope.sessionId) !== release) unsubscribe();
        },
        sessionRemoved(sessionId) {
          subscriptions.get(sessionId)?.();
          subscriptions.delete(sessionId);
          latest.delete(sessionId);
        },
        close() {
          closed = true;
          const releases = [...subscriptions.values()];
          subscriptions.clear();
          latest.clear();
          for (const release of releases) release();
        },
      };
      return source;
    },
  };
}
