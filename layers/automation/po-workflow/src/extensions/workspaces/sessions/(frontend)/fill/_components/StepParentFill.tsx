import { useT, type WebPluginSlotProps } from '@agimon-ai/po-core/web';
import { useStore } from '@tanstack/react-store';
import { useEffect } from 'react';

import { STEP_SESSION_PROVENANCE } from '../../../../../../types/webWorkflows';
import { StepParentStrip } from '../../_components/StepParentStrip';
import { stepPlace } from '../../_lib/stepPlace';
import { fetchStepRuns } from '../../_lib/terminalApi';
import { useStepParent } from '../../_lib/useStepParent';
import { workflowRunIdentity } from '../../_lib/workflowActivity';
import { runState } from '../../_lib/workflowRunPresentation';
import { focusRun, workflowRunsChannel, workflows } from '../../_lib/workflowsStore';

/** Non-step conversations have no strip. Never subscribe to the owner's channel. */
export function StepParentFill({
  sessionId,
  sessionContext,
  openSession,
  supportsSessionDockFace,
  holdSessionChannels,
  resolveSessionLiveStatus,
  lookupParent = fetchStepRuns,
}: WebPluginSlotProps & { lookupParent?: typeof fetchStepRuns }) {
  const t = useT();
  const step = sessionId !== null && sessionContext?.provenance === STEP_SESSION_PROVENANCE;
  // Hold only this step session's own channel (step-scoped parentRuns); never subscribe to the owner's channel.
  useEffect(() => {
    if (!step || sessionId === null || holdSessionChannels === undefined) return;
    return holdSessionChannels(sessionId, (frame) => {
      if (frame.type !== workflowRunsChannel.channel) return;
      const payload = workflowRunsChannel.parse(frame.payload);
      if (payload !== null) workflowRunsChannel.apply(sessionId, payload);
    });
  }, [step, sessionId, holdSessionChannels]);
  const parentRuns = useStore(workflows.store, (state) => workflows.select(state, sessionId).parentRuns);
  const place = step ? stepPlace(parentRuns, sessionId) : undefined;
  // After a reload the step session may not be live, so ask the durable registry once when empty.
  const { denied, status, label, retry } = useStepParent(
    step ? sessionId : null,
    sessionContext?.parentSessionId,
    place,
    resolveSessionLiveStatus,
    lookupParent,
    workflows,
    t,
  );
  if (!step || sessionId === null) return null;
  if (denied || !place) {
    return (
      <output className="flex gap-2 px-3 py-2 text-sm text-po-dim">
        {label}
        {status === 'error' && (
          <button type="button" className="text-po-blue" onClick={retry}>
            {t('workflow.ui.retryParent', 'Retry')}
          </button>
        )}
      </output>
    );
  }
  const owner = place.run.ownerSessionId ?? sessionContext.parentSessionId;
  const actionLabel =
    supportsSessionDockFace === true
      ? t('workflow.ui.openRunAction', 'Open run')
      : t('workflow.ui.openOwnerSession', 'Open owner session');
  return (
    <StepParentStrip
      workflow={place.run.workflowName ?? place.run.displayName}
      job={place.jobLabel}
      runStatus={runState(place.run)}
      actionLabel={actionLabel}
      onBack={
        owner === undefined || openSession === undefined
          ? undefined
          : () => {
              focusRun(owner, workflowRunIdentity(place.run), place.run.runId);
              if (supportsSessionDockFace === true) openSession(owner, { dockFace: 'workflow' });
              else openSession(owner);
            }
      }
    />
  );
}
