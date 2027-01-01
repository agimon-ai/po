import type { DirectHarnessRuntime } from '../types/server/directHarnessRuntime';
import { laneExtensionName } from './directHarnessRuntimeHelpers';
import type { LaneRuntimeScope } from './directHarnessRuntimeScope';

export const laneControls = <TContext extends object | undefined>(
  scope: LaneRuntimeScope<TContext>,
): Pick<DirectHarnessRuntime<TContext>, 'openLane' | 'closeLane'> => ({
  openLane(laneConversation, laneOptions) {
    if (scope.attached) return Promise.reject(new Error('Lanes open on the main lane.'));
    return scope.createLaneRuntime<TContext>(
      {
        ...(scope.options.onFullHistoryRead ? { onFullHistoryRead: scope.options.onFullHistoryRead } : {}),
        ...(scope.options.onStatsScan ? { onStatsScan: scope.options.onStatsScan } : {}),
        ...(scope.options.onQueueDiagnostics ? { onQueueDiagnostics: scope.options.onQueueDiagnostics } : {}),
        ...laneOptions,
        assistantParticipation: scope.options.assistantParticipation,
        canDispatchAssistantInput: scope.options.canDispatchAssistantInput,
        onAssistantInputsHeld: scope.options.onAssistantInputsHeld,
        bindProviderSession: scope.options.bindProviderSession,
        platform: scope.platform,
        models: scope.sourceModels,
      },
      {
        harness: scope.harness,
        storage: scope.storage,
        registry: scope.registry,
        snapshots: scope.projection.snapshots,
        metadataIndex: scope.projection.metadataIndex,
        conversation: laneConversation,
        laneProviderSessions: scope.laneProviderSessions,
        ownerClosing: () => scope.state.disposed || scope.disposePromise !== undefined,
        manualCompaction: scope.manualCompaction,
      },
    );
  },
  closeLane(conversationId) {
    if (scope.attached) throw new Error('Lanes close on the main lane.');
    scope.registry.uninstall({ name: laneExtensionName(conversationId) });
  },
});
