import type { PoHubChannel } from '@agimon-ai/po-core/hubChannel';

import { INFINITE_CANVAS_CHANGED_EVENT } from '../../../../../../constants/infiniteCanvas';

/**
 * Forwards each session's `infinite_canvas_changed` direct events (`{ path, sha256 }`, published by the session root on
 * every create or write) to the session's clients, so open boards refresh. It keeps no state, so a client that
 * connects later reads the board itself.
 */
export function createCanvasChangedChannel(): PoHubChannel {
  return {
    frameType: INFINITE_CANVAS_CHANGED_EVENT,
    start(host) {
      const stops = new Map<string, () => void>();
      return {
        payloadFor: () => undefined,
        sessionAdded(scope) {
          if (stops.has(scope.sessionId)) return;
          stops.set(
            scope.sessionId,
            host.directEvents.subscribe(INFINITE_CANVAS_CHANGED_EVENT, scope.sessionId, (change) =>
              host.publish(scope.sessionId, change),
            ),
          );
        },
        sessionRemoved(sessionId) {
          stops.get(sessionId)?.();
          stops.delete(sessionId);
        },
        close() {
          for (const stop of stops.values()) stop();
          stops.clear();
        },
      };
    },
  };
}
