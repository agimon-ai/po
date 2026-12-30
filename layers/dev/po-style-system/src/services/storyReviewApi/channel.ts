import type { PoHubChannel } from '@agimon-ai/po-core/hubChannel';
import { Check } from 'typebox/value';

import { STYLE_REVIEW_CHANNEL, StoryRevision } from '../../schemas/apiContracts';

// A revision invalidates one tile. Reconnecting clients fetch the complete ledger over HTTP.
export function createStoryReviewChannel(): PoHubChannel {
  return {
    frameType: STYLE_REVIEW_CHANNEL,
    start(host) {
      const stops = new Map<string, () => void>();
      return {
        payloadFor: () => undefined,
        sessionAdded({ sessionId }) {
          stops.get(sessionId)?.();
          stops.set(
            sessionId,
            host.directEvents.subscribe(STYLE_REVIEW_CHANNEL, sessionId, (payload) => {
              if (Check(StoryRevision, payload)) host.publish(sessionId, payload);
            }),
          );
        },
        sessionRemoved(id) {
          stops.get(id)?.();
          stops.delete(id);
        },
        close() {
          for (const stop of stops.values()) stop();
          stops.clear();
        },
      };
    },
  };
}
