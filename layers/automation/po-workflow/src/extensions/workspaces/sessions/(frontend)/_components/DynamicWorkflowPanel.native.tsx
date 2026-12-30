import { formatCollisionAwareShortIds, runBrowserCallback, t } from '@agimon-ai/po-core/native';
import type { WebPluginSlotProps } from '@agimon-ai/po-core/native';
import { useEffect, useCallback, useSyncExternalStore } from 'react';

import type { DynamicWorkflowRun } from '../../../../../types/dynamicWorkflow';
import { live, readable } from '../_lib/childWorkflow';
import { dynamicResolver, dynamicSpec } from '../_lib/dynamicChild';
import { agentsOf } from '../_lib/dynamicWorkflowState';
import { dynamicWorkflowRunsChannel, dynamicWorkflows } from '../_lib/dynamicWorkflowStore.native';
import { DynamicWorkflowView } from './DynamicWorkflowView.native';

const EMPTY_RUNS: DynamicWorkflowRun[] = [];

type WorkflowTab = Parameters<WebPluginSlotProps['openTransientTab']>[0];

export function dynamicWorkflowTab(): WorkflowTab {
  return {
    id: 'dynamic-workflow-runs',
    label: t('workflow.ui.dynamicWorkflows', 'Dynamic workflows'),
    panel: DynamicWorkflowPanel,
    retainComposer: true,
  };
}

export const resolveWorkflowTab = dynamicResolver(
  (id) => dynamicWorkflows.select(dynamicWorkflows.store.state, id),
  (notify) => {
    const sub = dynamicWorkflows.store.subscribe(notify);
    return () => sub.unsubscribe();
  },
  dynamicWorkflowRunsChannel,
  workflowAgentTab,
  () => t('workflow.ui.childUnavailable', 'Agent activity unavailable.'),
  runBrowserCallback,
);
export function workflowAgentTab(runId: string, session?: true): WorkflowTab {
  const id = 'dynamic-workflow-agent-' + (session ? 'session' : 'thread') + '-' + encodeURIComponent(runId);
  const label = t('workflow.ui.agentTranscript', 'Agent transcript');
  return {
    id,
    label: label + ' ' + formatCollisionAwareShortIds([runId]).get(runId),
    retainComposer: false,
    presentation: 'childConversation',
    panel: function DynamicChild(props) {
      const snapshot = useDynamicWorkflows(props.sessionId);
      const shortId =
        formatCollisionAwareShortIds(snapshot ? agentsOf(snapshot).map((a) => a.runId) : [runId]).get(runId) ??
        formatCollisionAwareShortIds([runId]).get(runId)!;
      const update = props.updateTransientTabLabel;
      useEffect(() => {
        update?.(id, label + ' ' + shortId);
      }, [update, shortId]);
      if (props.renderChildConversation)
        return (
          <>
            {props.renderChildConversation(
              dynamicSpec(
                props,
                snapshot,
                runId,
                session,
                shortId,
                () => props.openTransientTab(dynamicWorkflowTab()),
                t,
              ),
            )}
          </>
        );
      if (
        props.resolveSessionLiveStatus &&
        (!readable(props.ownerLiveStatus) || (session && !readable(props.resolveSessionLiveStatus(runId))))
      )
        return null;
      return <>{session ? props.renderSessionTranscript?.(runId) : props.renderThread(runId)}</>;
    },
  };
}

export function useDynamicWorkflows(sessionId: string | null) {
  const subscribe = useCallback((listener: () => void) => {
    const subscription = dynamicWorkflows.store.subscribe(listener);
    return () => subscription.unsubscribe();
  }, []);
  return useSyncExternalStore(subscribe, () => dynamicWorkflows.select(dynamicWorkflows.store.state, sessionId));
}

export function DynamicWorkflowPanel({
  sessionId,
  openTransientTab,
  ownerLiveStatus,
  connected = live(ownerLiveStatus),
}: WebPluginSlotProps & { connected?: boolean }) {
  const snapshot = useDynamicWorkflows(sessionId);
  return (
    <DynamicWorkflowView
      runs={snapshot?.runs ?? EMPTY_RUNS}
      unlinkedAgents={snapshot?.unlinkedAgents}
      connected={connected}
      onOpenAgent={(runId, session) => {
        if (sessionId !== null) openTransientTab(workflowAgentTab(runId, session));
      }}
    />
  );
}
