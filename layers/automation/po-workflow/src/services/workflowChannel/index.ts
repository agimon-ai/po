import type { PoHubChannel, PoHubSessionScope } from '@agimon-ai/po-core/hubChannel';

import { DYNAMIC_WORKFLOW_CHANNEL } from '../../constants/dynamicWorkflow';
import type { DynamicWorkflowSnapshot } from '../../types/dynamicWorkflow';

export function createWorkflowChannel(): PoHubChannel {
  return {
    frameType: DYNAMIC_WORKFLOW_CHANNEL,
    start(host) {
      const latest = new Map<string, DynamicWorkflowSnapshot>();
      const subscriptions = new Map<string, () => void>();
      const scopes = new Map<string, PoHubSessionScope>();
      return {
        payloadFor: (scope) => latest.get(scope.sessionId),
        sessionAdded(scope) {
          subscriptions.get(scope.sessionId)?.();
          scopes.set(scope.sessionId, scope);
          latest.delete(scope.sessionId);
          subscriptions.set(
            scope.sessionId,
            host.directEvents.subscribe(
              DYNAMIC_WORKFLOW_CHANNEL,
              scope.sessionId,
              (value) => {
                if (scopes.get(scope.sessionId) !== scope || !value || typeof value !== 'object') return;
                const snapshot = value as DynamicWorkflowSnapshot;
                if (snapshot.version !== 1 || snapshot.sessionId !== scope.sessionId || !Array.isArray(snapshot.runs))
                  return;
                const detached = structuredClone(snapshot);
                latest.set(scope.sessionId, detached);
                host.publish(scope.sessionId, detached);
              },
              { replayLatest: true },
            ),
          );
        },
        sessionRemoved(id) {
          subscriptions.get(id)?.();
          subscriptions.delete(id);
          scopes.delete(id);
          latest.delete(id);
        },
        close() {
          for (const unsubscribe of subscriptions.values()) unsubscribe();
          subscriptions.clear();
          scopes.clear();
          latest.clear();
        },
      };
    },
  };
}
