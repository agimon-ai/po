import { useT } from '@agimon-ai/po-core/web';
import { Button, StatusBadge, WorkflowIcon } from '@agimon-ai/po-web-components';

import { statusToneForState, workflowStateLabel } from '../_lib/workflowRunPresentation';

/**
 * The line above a step session's conversation: which workflow and job it is a step of, its run
 * status badge, and the way back to that run. Without a run to go back to it says so plainly and
 * offers no link.
 */
export function StepParentStrip({
  workflow,
  job,
  runStatus,
  actionLabel,
  onBack,
}: {
  /** Absent when the run this step belonged to is no longer available. */
  workflow?: string;
  job?: string;
  /** Live run state key (e.g. 'running', 'waiting', 'paused', 'failed', 'stale'). */
  runStatus?: string;
  /** Override for the jump button label (defaults to 'Open run'). */
  actionLabel?: string;
  onBack?: () => void;
}) {
  const t = useT();
  return (
    <div
      data-testid="step-parent-strip"
      className="flex min-h-7 min-w-0 max-w-full flex-wrap items-center gap-x-2 gap-y-1 rounded-md border border-po-border-soft bg-po-panel/70 px-2.5 py-0.5 text-sm text-po-dim [@media(pointer:coarse)]:min-h-11"
    >
      <WorkflowIcon aria-hidden className="size-4 shrink-0 text-po-dim" />
      {workflow === undefined ? (
        <span className="min-w-0 flex-1 truncate text-sm text-po-dim">
          {' '}
          {t(
            'workflow.ui.stepOfAWorkflowRunThatIsNoLongerAvailable',
            'Step of a workflow run that is no longer available',
          )}{' '}
        </span>
      ) : (
        <span className="min-w-0 flex-1 truncate text-sm text-po-dim">
          {t('workflow.ui.stepOf', 'Step of')} <span className="font-semibold text-po-hi">{workflow}</span>
          {job === undefined ? null : <> · {job}</>}
        </span>
      )}
      {workflow !== undefined && runStatus !== undefined ? (
        <StatusBadge
          size="xs"
          tone={statusToneForState(runStatus)}
          data-testid="step-parent-status"
          data-run-state={runStatus}
        >
          {t('workflow.ui.runStatusBadge', 'Run: {status}', { status: workflowStateLabel(t, runStatus) })}
        </StatusBadge>
      ) : null}
      {workflow === undefined || onBack === undefined ? null : (
        <Button
          variant="link"
          size="sm"
          data-testid="step-parent-back"
          onClick={onBack}
          className="h-auto shrink-0 px-0 text-po-text"
        >
          {actionLabel ?? t('workflow.ui.openRunAction', 'Open run')}
        </Button>
      )}
    </div>
  );
}
