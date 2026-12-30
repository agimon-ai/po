import { useT } from '@agimon-ai/po-core/web';
import type { WebPluginSlotProps } from '@agimon-ai/po-core/web';
import { ArrowRightIcon, Button, ChevronDownIcon, ChevronRightIcon, Dot } from '@agimon-ai/po-web-components';
import { useStore } from '@tanstack/react-store';
import { useState } from 'react';

import { dynamicWorkflowTab } from '../../_components/DynamicWorkflowPanel';
import { DynamicWorkflowActivity } from '../../_components/DynamicWorkflowView';
import { WorkflowDuration } from '../../_components/WorkflowDuration';
import { PendingLaunchBanner } from '../../_components/WorkflowRunParts';
import { openCatalog } from '../../_lib/catalogStore';
import { dynamicWorkflows } from '../../_lib/dynamicWorkflowStore';
import {
  type WorkflowActivityGroupName,
  type WorkflowActivityRow,
  type WorkflowActivityTone,
  workflowActivityGroupLabel,
  workflowActivityGroups,
  workflowActivityRows,
  workflowRunIdentity,
} from '../../_lib/workflowActivity';
import { dotToneForState, workflowStateLabel } from '../../_lib/workflowRunPresentation';
import { dismissPendingLaunch, requestLaunch, workflows } from '../../_lib/workflowsStore';
import { WorkflowDockPanel } from '../../dock/_components/WorkflowDockPanel';

const TONE_DETAIL: Readonly<Record<WorkflowActivityTone, string>> = {
  running: 'text-po-dim',
  paused: 'text-po-blue',
  waiting: 'text-po-magenta',
  failed: 'text-po-red',
  done: 'text-po-dim',
  skipped: 'text-po-dim',
};

const GROUP_LABEL: Readonly<Record<WorkflowActivityGroupName, string>> = {
  attention: 'text-po-magenta',
  running: 'text-po-yellow',
  completed: 'text-po-green',
};

/**
 * The workflows group's body in the activity dock: every YAML run this session
 * started, split into needs attention, running and completed, then the dynamic
 * workflows its agent started from code mode.
 *
 * A session keeps its whole history, so the groups fold: attention and running
 * open because they need a look or are moving, and completed stays out of the way
 * until somebody asks. The catalog link stays under the runs, so a session with
 * history can still start another.
 */
export function WorkflowsActivitySection({
  sessionId,
  ownerLiveStatus,
  sessionContext,
  openSession,
  openTransientTab,
  sendSessionFrame,
}: WebPluginSlotProps) {
  const t = useT();
  const runs = useStore(workflows.store, (state) => workflows.select(state, sessionId).runs);
  const pendingLaunch = useStore(workflows.store, (state) => workflows.select(state, sessionId).pendingLaunch);
  const snapshot = useStore(dynamicWorkflows.store, (state) => dynamicWorkflows.select(state, sessionId));
  const dynamicRuns = snapshot?.runs ?? [];
  const [openedAt] = useState(Date.now);
  const [folded, setFolded] = useState<Partial<Record<WorkflowActivityGroupName, boolean>>>({});

  const groups = workflowActivityGroups(workflowActivityRows(runs, openedAt, sessionId, t));
  const launchDisabledReason =
    sessionId === null
      ? t('workflow.ui.openSessionToLaunchWorkflow', 'Open a session to launch a workflow.')
      : sessionContext?.sessionId !== sessionId
        ? t('workflow.ui.sessionUnavailableForWorkflowLaunch', 'Workflow launch is unavailable in this session.')
        : undefined;
  const launch = (
    <Button
      variant="link"
      size="sm"
      data-testid="activity-workflow-launch"
      className="h-auto gap-1 self-start px-0 text-po-green"
      disabled={launchDisabledReason !== undefined}
      title={launchDisabledReason}
      onClick={() => {
        if (sessionId === null || launchDisabledReason !== undefined) return;
        openCatalog(sessionId);
      }}
    >
      {' '}
      {t('workflow.ui.launchAWorkflow', 'Launch a workflow')} <ArrowRightIcon aria-hidden className="size-3.5" />
    </Button>
  );
  // Runs the agent started with the dynamicWorkflow namespace; the tab shows their graphs.
  const dynamic =
    !snapshot?.unlinkedAgents?.length && dynamicRuns.length === 0 ? null : (
      <div data-testid="activity-dynamic-workflows" className="flex flex-col gap-0.5">
        <span className="px-1 py-0.5 text-sm font-semibold text-po-hi">{t('workflow.ui.dynamic', 'Dynamic')}</span>
        <DynamicWorkflowActivity
          connected={ownerLiveStatus?.connection === 'connected' && ownerLiveStatus.freshness === 'live'}
          runs={dynamicRuns}
          unlinkedAgents={snapshot?.unlinkedAgents}
          onOpen={() => openTransientTab(dynamicWorkflowTab())}
        />
      </div>
    );
  const pendingBanner =
    pendingLaunch === undefined ? null : (
      <PendingLaunchBanner
        compact
        pending={pendingLaunch}
        onRetry={
          sessionId !== null && pendingLaunch.line !== undefined
            ? () => requestLaunch(sendSessionFrame, sessionId, pendingLaunch.line!, pendingLaunch.workflowPath)
            : undefined
        }
        onDismiss={sessionId !== null ? () => dismissPendingLaunch(sessionId) : undefined}
      />
    );
  if (groups.length === 0 && dynamic === null && pendingBanner === null) {
    return (
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
        <p data-testid="activity-summary-workflows" className="text-sm text-po-dim">
          {' '}
          {t('workflow.ui.idle', 'Idle')}{' '}
        </p>
        {launch}
      </div>
    );
  }
  const RunRow = ({ row }: { row: WorkflowActivityRow }) => {
    // A run handed to its own workflow session opens that session; one this
    // session runs itself opens here.
    const delegated = row.ownerSessionId !== undefined && openSession !== undefined;
    return (
      <Button
        variant="ghost"
        size="card"
        data-testid={`activity-workflow-${row.runKey}`}
        data-run-tone={row.tone}
        data-delegated={delegated}
        title={
          delegated
            ? t('workflow.extra.lower.openItsWorkflowSession', 'open its workflow session')
            : t('workflow.ui.openWorkflowRunInTab', 'Open this workflow run in a tab')
        }
        onClick={() => {
          if (row.ownerSessionId !== undefined && openSession !== undefined) {
            openSession(row.ownerSessionId);
            return;
          }
          if (sessionId === null) return;
          const run = runs.find((item) => workflowRunIdentity(item) === row.identity);
          if (!run) return;
          openTransientTab({
            id: `workflows-run-${encodeURIComponent(row.identity)}`,
            label: row.name,
            retainComposer: true,
            panel: (props) => <WorkflowDockPanel {...props} identity={row.identity} />,
          });
        }}
        className="min-w-0 gap-0.5 rounded-md px-1 py-1 hover:bg-po-panel"
      >
        <span className="flex min-w-0 items-center gap-1.5">
          <Dot tone={dotToneForState(row.tone)} pulse={row.tone === 'running'} />
          <span className="sr-only">{workflowStateLabel(t, row.tone)}</span>
          <span
            className={`min-w-0 flex-1 truncate text-base font-semibold ${
              row.tone === 'running' || row.tone === 'paused' || row.tone === 'waiting' ? 'text-po-hi' : 'text-po-dim'
            }`}
          >
            {row.name}
          </span>
          <span className="shrink-0 text-sm text-po-dim">
            <WorkflowDuration startedAt={row.startedAt} endedAt={row.finishedAt} />
          </span>
        </span>
        <span className={`truncate pl-3 text-sm ${TONE_DETAIL[row.tone]}`}>{row.detail}</span>
      </Button>
    );
  };

  return (
    <div data-testid="activity-workflow-runs" className="flex flex-col gap-0.5">
      {pendingBanner}
      {groups.map((group) => {
        const open = folded[group.name] ?? group.openByDefault;
        return (
          <div key={group.name} className="flex flex-col gap-0.5">
            <Button
              variant="ghost"
              size="xs"
              data-testid={`activity-workflow-group-${group.name}`}
              data-open={open}
              aria-expanded={open}
              onClick={() => setFolded((current) => ({ ...current, [group.name]: !open }))}
              className="justify-start gap-1.5 rounded-md px-1 py-0.5 hover:bg-po-panel"
            >
              {open ? (
                <ChevronDownIcon className="h-2.5 w-2.5 text-po-faint" />
              ) : (
                <ChevronRightIcon className="h-2.5 w-2.5 text-po-faint" />
              )}
              <span className={`inline-block text-sm font-semibold ${GROUP_LABEL[group.name]}`}>
                {workflowActivityGroupLabel(t, group.name)}
              </span>
              <span className="text-2xs text-po-faint">{group.rows.length}</span>
            </Button>
            {open ? (
              <div className="flex flex-col gap-0.5 pl-2">
                {group.rows.map((row) => (
                  <RunRow key={row.identity} row={row} />
                ))}
              </div>
            ) : (
              <span className="truncate pl-5 text-sm text-po-dim">
                {group.rows
                  .slice(0, 2)
                  .map((row) => row.name)
                  .join(', ')}
                {group.rows.length > 2
                  ? t('workflow.ui.andMore', ', and {count} more', { count: group.rows.length - 2 })
                  : ''}
              </span>
            )}
          </div>
        );
      })}
      {dynamic}
      <div className="pt-1.5 pl-1">{launch}</div>
    </div>
  );
}
