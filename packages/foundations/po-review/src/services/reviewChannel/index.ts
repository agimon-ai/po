import type { PoHubChannel, PoHubChannelSource } from '@agimon-ai/po-core/hubChannel';
import { isReviewView, REVIEW_CHANNEL, type ReviewView } from '@agimon-ai/po-core/review';

/**
 * Relays each session's merged review view to the cockpit. The owning session builds the view; this hub
 * channel keeps only the latest one for late subscribers.
 */
export function createReviewActivityChannel(): PoHubChannel {
  return {
    frameType: REVIEW_CHANNEL,
    start(host) {
      const latest = new Map<string, ReviewView>();
      const subscriptions = new Map<string, () => void>();
      const source: PoHubChannelSource = {
        payloadFor: (scope) => latest.get(scope.sessionId),
        sessionAdded(scope) {
          subscriptions.get(scope.sessionId)?.();
          latest.delete(scope.sessionId);
          const unsubscribe = host.directEvents.subscribe(
            REVIEW_CHANNEL,
            scope.sessionId,
            (payload) => {
              if (!isReviewView(payload)) return;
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
