/*
 * Plain CSF objects; the style-system renderer resolves the default export by
 * looking for a bare `const meta`, so the export is not named at the point of
 * definition.
 *
 * The variants render the panel's view with fixed runs. The empty frame renders
 * the live panel itself, which needs no API.
 */
import { bindSessionApiWorkspace } from '@agimon-ai/po-core/web';
import { Button, Dot, StatusBadge } from '@agimon-ai/po-web-components';
import { slotPropsFixture, storyTheme } from '@agimon-ai/po-web-dashboard/testing';
import type { ReactNode } from 'react';

import type { WorkflowRunView } from '../../../../../../types/webWorkflows';
import { MIXED_WORKFLOW, RUNNING_WORKFLOW } from '../../_components/dynamicWorkflow.fixtures';
import { dynamicWorkflows } from '../../_lib/dynamicWorkflowStore';
import {
  SESSION_ID,
  DYNAMIC_STEP_IDS,
  NOW,
  running,
  earlier,
  failed,
  paused,
  waiting,
  succeeded,
  starting,
  fannedOut,
  nestedRun,
  nestedFailedRun,
  SELECTION_FALLBACKS,
} from './workflowDock.fixtures';
import { WorkflowDockPanel, WorkflowDockView, WorkflowJobTree } from './WorkflowDockPanel';

const noop = (): void => undefined;

bindSessionApiWorkspace(() => 'stories');

DYNAMIC_STEP_IDS.forEach((sessionId, index) =>
  dynamicWorkflows.update(sessionId, () => ({
    version: 1,
    revision: 1,
    sessionId,
    runs: index === 0 ? [RUNNING_WORKFLOW, MIXED_WORKFLOW] : [MIXED_WORKFLOW],
  })),
);

function DockFrame({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-2">
      <span className="text-2xs uppercase tracking-widest text-po-dim">{label}</span>
      <div className="flex h-[640px] w-[300px] flex-col overflow-hidden border-l border-po-border bg-po-rail">
        <div className="flex h-11 shrink-0 items-center gap-3 border-b border-po-border px-4">
          <span className="text-2xs font-bold tracking-widest text-po-faint">ACTIVITY</span>
          <span className="text-2xs font-bold tracking-widest text-po-faint">CONTEXT</span>
          <span className="text-2xs font-bold tracking-widest text-po-hi">WORKFLOW</span>
        </div>
        {children}
      </div>
    </div>
  );
}

function View({ runs }: { runs: WorkflowRunView[] }) {
  return (
    <WorkflowDockView
      runs={runs}
      run={runs[0]!}
      now={NOW}
      sessionId={SESSION_ID}
      onSelectRun={noop}
      onOpenStep={noop}
      onDeleted={noop}
    />
  );
}

const meta = {
  title: 'Workflow/WorkflowDockPanel',
  component: WorkflowDockView,
  tags: ['style-system'],
};

export default meta;

export const Playground = {
  render: () => (
    <div className="flex flex-wrap gap-8 bg-po-bg p-6">
      <DockFrame label="running · complete job and step tree">
        <View runs={[running, earlier]} />
      </DockFrame>
      <DockFrame label="failed">
        <View runs={[failed]} />
      </DockFrame>
      <DockFrame label="paused">
        <View runs={[paused]} />
      </DockFrame>
      <DockFrame label="succeeded">
        <View runs={[succeeded]} />
      </DockFrame>
      <DockFrame label="starting">
        <View runs={[starting]} />
      </DockFrame>
      <DockFrame label="no run in this session">
        <WorkflowDockPanel
          {...slotPropsFixture({ sessionId: 'workflow-dock-empty' }).props}
          sessionContext={{ sessionId: 'workflow-dock-empty' }}
        />
      </DockFrame>
    </div>
  ),
};

/** A step whose agent started dynamic workflows says so in the tree, before anyone opens it. */
export const WithDynamicRuns = {
  tags: ['mockup'],
  render: () => (
    <div className="flex flex-wrap gap-8 bg-po-bg p-6">
      <DockFrame label="running · two steps fanned out">
        <View runs={[fannedOut]} />
      </DockFrame>
    </div>
  ),
};

/*
 * A run parked on the person's approval. It is a gentle ask, not a failure: rose instead of red,
 * no recover hint, and the asking step is not shown as moving. Approved target images live in
 * .tmp/design/po-workflow/WorkflowDockPanel/approved (the right-hand frame).
 */
export const Waiting = {
  tags: ['mockup'],
  render: () => (
    <div className="flex flex-wrap gap-8 bg-po-bg p-6">
      <DockFrame label="waiting for approval">
        <View runs={[waiting]} />
      </DockFrame>
    </div>
  ),
};

export const WaitingDark = {
  tags: ['mockup'],
  render: () => (
    <div className="flex flex-wrap gap-8 bg-po-bg p-6" style={storyTheme('dark')}>
      <DockFrame label="waiting for approval">
        <View runs={[waiting]} />
      </DockFrame>
    </div>
  ),
};

function WaitingTargetDock({ scheme = 'light' }: { scheme?: 'light' | 'dark' }) {
  return (
    <div className="flex flex-wrap gap-8 bg-po-bg p-6" style={storyTheme(scheme)}>
      <DockFrame label="target · waiting for approval (stop + review CTA)">
        <div className="flex min-h-0 flex-1 flex-col">
          <div className="flex items-start justify-between gap-2 border-b border-po-border px-4 py-3">
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-2">
                <Dot tone="magenta" />
                <span className="truncate text-sm font-semibold text-po-hi">{waiting.displayName}</span>
              </div>
              <p className="mt-0.5 truncate text-xs text-po-dim">approve &gt; Confirm production deploy</p>
            </div>
            <StatusBadge tone="accent" size="xs">
              Waiting
            </StatusBadge>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto px-3 py-3">
            <output
              aria-live="polite"
              className="mb-3 flex flex-col gap-2 rounded-md border border-po-magenta/40 bg-po-magenta/10 px-3 py-2.5"
            >
              <div className="flex items-center gap-2 text-xs font-medium text-po-hi">
                <Dot tone="magenta" />
                <span>Waiting for your approval</span>
              </div>
              <p className="text-xs text-po-dim">
                The deploy step is paused until you approve or reject the pending request.
              </p>
              <div className="flex flex-wrap gap-2 pt-0.5">
                <Button size="xs" variant="primary" onClick={noop}>
                  Review approval
                </Button>
              </div>
            </output>
            <WorkflowJobTree run={waiting} now={NOW} onOpenStep={noop} />
          </div>
          <div className="flex items-center justify-between gap-2 border-t border-po-border px-3 py-2.5">
            <Button size="xs" variant="outline" onClick={noop}>
              Start workflow
            </Button>
            <Button size="xs" variant="danger" onClick={noop}>
              Stop
            </Button>
          </div>
        </div>
      </DockFrame>
    </div>
  );
}

/** Phase 1 target (I-1): Waiting dock with Review approval CTA and Stop footer action. */
export const WaitingTarget = {
  tags: ['style-system', 'web'],
  render: () => <WaitingTargetDock scheme="light" />,
};

/** Phase 1 target (I-1): Waiting dock in dark mode. */
export const WaitingTargetDark = {
  tags: ['style-system', 'web'],
  render: () => <WaitingTargetDock scheme="dark" />,
};

function StopConfirmTarget({ scheme = 'light' }: { scheme?: 'light' | 'dark' }) {
  return (
    <div className="flex flex-wrap gap-6 bg-po-bg p-6" style={storyTheme(scheme)}>
      <div className="flex w-[360px] flex-col gap-3 rounded-lg border border-po-border bg-po-panel p-5 shadow-md">
        <div className="flex items-center gap-2">
          <StatusBadge tone="running" size="xs">
            Running
          </StatusBadge>
          <span className="text-xs text-po-dim">release-14</span>
        </div>
        <h2 className="text-base font-semibold text-po-hi">Stop this workflow run?</h2>
        <p className="text-sm text-po-text">
          Stopping cancels the active step in job <span className="font-mono text-po-hi">build</span>. Child step
          sessions remain accessible in history, and you can start a fresh run later.
        </p>
        <div className="flex justify-end gap-2 pt-2">
          <Button size="sm" variant="outline" onClick={noop}>
            Cancel
          </Button>
          <Button size="sm" variant="danger" onClick={noop}>
            Stop workflow
          </Button>
        </div>
      </div>

      <div className="flex w-[360px] flex-col gap-3 rounded-lg border border-po-border bg-po-panel p-5 shadow-md">
        <div className="flex items-center gap-2">
          <StatusBadge tone="accent" size="xs">
            Waiting
          </StatusBadge>
          <span className="text-xs text-po-dim">deploy-7</span>
        </div>
        <h2 className="text-base font-semibold text-po-hi">Stop waiting workflow?</h2>
        <p className="text-sm text-po-text">
          This run is waiting for your approval. Stopping cancels the run and withdraws any pending approval requests so
          nothing stays stuck in your inbox.
        </p>
        <div className="flex justify-end gap-2 pt-2">
          <Button size="sm" variant="outline" onClick={noop}>
            Cancel
          </Button>
          <Button size="sm" variant="danger" onClick={noop}>
            Stop and withdraw approval
          </Button>
        </div>
      </div>
    </div>
  );
}

/** Phase 1 target (I-3a): Stop confirmation dialogs for running and waiting workflows. */
export const StopConfirm = {
  tags: ['style-system', 'web'],
  render: () => <StopConfirmTarget scheme="light" />,
};

/** Phase 1 target (I-3a): Stop confirmation dialogs in dark mode. */
export const StopConfirmDark = {
  tags: ['style-system', 'web'],
  render: () => <StopConfirmTarget scheme="dark" />,
};

function FailedRecoverDock({ scheme = 'light' }: { scheme?: 'light' | 'dark' }) {
  return (
    <div className="flex flex-wrap gap-8 bg-po-bg p-6" style={storyTheme(scheme)}>
      <DockFrame label="target · failed with 1-click recover">
        <div className="flex min-h-0 flex-1 flex-col">
          <div className="flex items-start justify-between gap-2 border-b border-po-border px-4 py-3">
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-2">
                <Dot tone="red" />
                <span className="truncate text-sm font-semibold text-po-hi">{failed.displayName}</span>
              </div>
              <p className="mt-0.5 truncate text-xs text-po-red">Failed at test &gt; pnpm test</p>
            </div>
            <StatusBadge tone="error" size="xs">
              Failed
            </StatusBadge>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto px-3 py-3">
            <div
              role="alert"
              className="mb-3 flex flex-col gap-2 rounded-md border border-po-red/40 bg-po-red/10 px-3 py-2.5"
            >
              <div className="text-xs font-medium text-po-red">{failed.errorMessage}</div>
              <div className="flex flex-wrap gap-2">
                <Button size="xs" variant="primary" onClick={noop}>
                  Ask agent to recover
                </Button>
                <Button size="xs" variant="outline" onClick={noop}>
                  Inspect step
                </Button>
              </div>
            </div>
            <WorkflowJobTree run={failed} now={NOW} onOpenStep={noop} />
          </div>
        </div>
      </DockFrame>
    </div>
  );
}

/** Phase 1 target (I-3a): Failed dock with 1-click Ask agent to recover CTA. */
export const FailedRecoverTarget = {
  tags: ['style-system', 'web'],
  render: () => <FailedRecoverDock scheme="light" />,
};

function NestedChildJobsTarget({
  scheme = 'light',
  failedChild = false,
  collapsed = false,
}: {
  scheme?: 'light' | 'dark';
  failedChild?: boolean;
  collapsed?: boolean;
}) {
  const run = failedChild ? nestedFailedRun : nestedRun;
  return (
    <div className="min-h-screen bg-po-bg p-6 font-sans text-po-text" style={storyTheme(scheme)}>
      <div className="max-w-sm">
        <p className="mb-3 text-sm text-po-dim">Job tree target. Child jobs stay inside their parent.</p>
        <div className="border-l border-po-border bg-po-rail">
          <div className="flex items-center gap-2 border-b border-po-border px-4 py-3">
            <span className="min-w-0 flex-1 truncate text-base font-semibold text-po-hi">{nestedRun.displayName}</span>
            <StatusBadge tone="running" size="xs">
              running
            </StatusBadge>
          </div>
          <WorkflowJobTree
            run={run}
            now={NOW}
            onOpenStep={noop}
            initiallyCollapsed={collapsed ? ['setup', 'build', 'release'] : ['setup', 'release']}
          />
        </div>
        <p className="mt-3 text-sm text-po-dim">
          Expand or collapse a job. Step navigation is not connected in this mockup.
        </p>
      </div>
    </div>
  );
}

/** A run whose model choice was not declared says what it used instead. */
export const SelectionFallbackTarget = {
  tags: ['mockup', 'style-system', 'web'],
  render: () => (
    <div className="flex flex-wrap gap-8 bg-po-bg p-6">
      <DockFrame label="model choice fell back">
        <View runs={[{ ...running, selectionWarnings: SELECTION_FALLBACKS }]} />
      </DockFrame>
    </div>
  ),
};
export const NestedChildJobs = { tags: ['style-system', 'web'], render: () => <NestedChildJobsTarget /> };
export const NestedChildJobsDark = {
  tags: ['style-system', 'web'],
  render: () => <NestedChildJobsTarget scheme="dark" />,
};
export const NestedChildJobsFailed = {
  tags: ['style-system', 'web'],
  render: () => <NestedChildJobsTarget failedChild />,
};
export const NestedChildJobsCollapsed = {
  tags: ['style-system', 'web'],
  render: () => <NestedChildJobsTarget collapsed />,
};
