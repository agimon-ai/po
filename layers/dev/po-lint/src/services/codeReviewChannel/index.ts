import type { PoHubChannel, PoHubChannelSource } from '@agimon-ai/po-core/hubChannel';

import { CODE_REVIEW_CHANNEL } from '../../constants/codeReview';
import type { CodeReviewView } from '../../types/webCodeReview';

function isView(value: unknown): value is CodeReviewView {
  return (
    typeof value === 'object' &&
    value !== null &&
    Array.isArray((value as { findings?: unknown }).findings) &&
    Array.isArray((value as { reviewing?: unknown }).reviewing)
  );
}

/**
 * Relays each session's review view to the cockpit. The owning session builds
 * the view; this hub channel only keeps the latest one for late subscribers.
 */
export function createCodeReviewChannel(): PoHubChannel {
  return {
    frameType: CODE_REVIEW_CHANNEL,
    start(host) {
      const latest = new Map<string, CodeReviewView>();
      const subscriptions = new Map<string, () => void>();
      const source: PoHubChannelSource = {
        payloadFor: (scope) => latest.get(scope.sessionId),
        sessionAdded(scope) {
          subscriptions.get(scope.sessionId)?.();
          latest.delete(scope.sessionId);
          const unsubscribe = host.directEvents.subscribe(
            CODE_REVIEW_CHANNEL,
            scope.sessionId,
            (payload) => {
              if (!isView(payload)) return;
              latest.set(scope.sessionId, payload);
              host.publish(scope.sessionId, payload);
            },
            { replayLatest: true },
          );
          subscriptions.set(scope.sessionId, unsubscribe);
        },
        sessionRemoved(sessionId) {
          subscriptions.get(sessionId)?.();
          subscriptions.delete(sessionId);
          latest.delete(sessionId);
        },
        close() {
          for (const unsubscribe of subscriptions.values()) unsubscribe();
          subscriptions.clear();
          latest.clear();
        },
      };
      return source;
    },
  };
}
