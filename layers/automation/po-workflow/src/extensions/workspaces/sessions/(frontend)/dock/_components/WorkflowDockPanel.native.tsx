import type { WebPluginSlotProps } from '@agimon-ai/po-core/native';

import { useWorkflows, WorkflowRunPanel } from '../../_components/WorkflowPanel.native';
import { stepPlace } from '../../_lib/stepPlace';
import { ownsRun, workflowRunIdentity } from '../../_lib/workflowActivity';
import { focusRun } from '../../_lib/workflowsStore.native';

export function WorkflowDockPanel(props: WebPluginSlotProps) {
  const state = useWorkflows(props.sessionId);
  const owned = state.runs.filter((run) => ownsRun(run, props.sessionId));
  // A step's own session owns no run, so it views the run it is a step of, read-only, from where it sits.
  const place = owned.length === 0 ? stepPlace(state.parentRuns, props.sessionId, state.focusedRunId) : undefined;
  const runs = place === undefined ? owned : [place.run];
  const run =
    (state.focusedRunId === undefined ? undefined : runs.find((item) => item.runId === state.focusedRunId)) ??
    runs.find((item) => workflowRunIdentity(item) === state.focusedRun) ??
    runs[0];
  const generationReplaced =
    state.focusedRunId !== undefined &&
    run !== undefined &&
    run.runId !== undefined &&
    run.runId !== state.focusedRunId;
  return (
    <WorkflowRunPanel
      key={JSON.stringify([props.sessionId, run && workflowRunIdentity(run)])}
      {...props}
      run={run}
      runs={runs}
      generationReplaced={generationReplaced}
      sheet
      current={place === undefined ? undefined : { job: place.job, step: place.step }}
      onSelectRun={(item) => {
        if (props.sessionId !== null && ownsRun(item, props.sessionId))
          focusRun(props.sessionId, workflowRunIdentity(item), item.runId);
      }}
    />
  );
}
