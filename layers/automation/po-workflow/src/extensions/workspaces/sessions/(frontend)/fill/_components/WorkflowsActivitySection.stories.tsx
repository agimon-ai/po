import { builtinTheme, themeCssText } from '@agimon-ai/po-theme';
/*
 * Plain CSF objects; the style-system renderer resolves the default export by
 * looking for a bare `const meta`, so the export is not named at the point of
 * definition. The props come from the contracts package's own testing fixture
 * rather than a hand-rolled stub, so a change to the slot contract breaks this
 * story at the type level instead of silently drifting.
 */
import { slotPropsFixture } from '@agimon-ai/po-web-dashboard/testing';

import type { WorkflowRunView } from '../../../../../../types/webWorkflows';
import { MIXED_WORKFLOW, RUNNING_WORKFLOW } from '../../_components/dynamicWorkflow.fixtures';
import { dynamicWorkflows } from '../../_lib/dynamicWorkflowStore';
import { workflows } from '../../_lib/workflowsStore';
import { WorkflowsActivitySection } from './WorkflowsActivitySection';

/** Its own session id, so a story that seeds this store cannot disturb another's. */
const SESSION_ID = 'workflows-activity';
const IDLE_SESSION_ID = 'workflows-activity-idle';
const MIXED_SESSION_ID = 'workflows-activity-mixed';
const DYNAMIC_SESSION_ID = 'workflows-activity-dynamic';
const PENDING_SESSION_ID = 'workflows-activity-pending';
const MINUTE_MS = 60_000;

const run = (
  overrides: Partial<WorkflowRunView> & Pick<WorkflowRunView, 'runKey' | 'displayName'>,
): WorkflowRunView => ({
  workspace: 'po',
  workflowPath: '.po/workflows/release.workflow.yaml',
  stage: 'running',
  // Relative, so the elapsed time each row prints stays a plausible few minutes.
  startedAt: new Date(Date.now() - 7 * MINUTE_MS).toISOString(),
  jobs: [],
  // Each run was launched into its own workflow session, so a row opens that session.
  ownerSessionId: `${overrides.runKey}-session`,
  launcherSessionId: SESSION_ID,
  ...overrides,
});

// The dock renders whatever the workflow registry channel last reported, so
// the story seeds the same store that channel writes into.
workflows.update(SESSION_ID, (current) => ({
  ...current,
  runs: [
    run({ runKey: 'release-14', displayName: 'release', position: { job: 'build', step: 'pnpm build' } }),
    run({ runKey: 'nightly-14', displayName: 'nightly', executionState: 'paused' }),
    // Parked on the person's approval: live, and a gentle ask rather than a failure.
    run({ runKey: 'deploy-7', displayName: 'deploy', stage: 'error', outcome: 'interrupted', waiting: true }),
    run({
      runKey: 'release-13',
      displayName: 'release',
      stage: 'error',
      outcome: 'failed',
      errorMessage: "job 'test' exited 1",
      finishedAt: new Date(Date.now() - 40 * MINUTE_MS).toISOString(),
      startedAt: new Date(Date.now() - 52 * MINUTE_MS).toISOString(),
    }),
    run({
      runKey: 'hotfix-12',
      displayName: 'hotfix',
      stage: 'completed',
      outcome: 'success',
      finishedAt: new Date(Date.now() - 90 * MINUTE_MS).toISOString(),
      startedAt: new Date(Date.now() - 95 * MINUTE_MS).toISOString(),
    }),
    run({
      runKey: 'nightly-11',
      displayName: 'nightly',
      stage: 'completed',
      outcome: 'skipped',
      finishedAt: new Date(Date.now() - 300 * MINUTE_MS).toISOString(),
      startedAt: new Date(Date.now() - 301 * MINUTE_MS).toISOString(),
    }),
  ],
}));

const props = (sessionId: string) => ({ ...slotPropsFixture({ sessionId }).props, sessionContext: { sessionId } });

const meta = {
  title: 'Workflow/WorkflowsActivitySection',
  component: WorkflowsActivitySection,
  tags: ['style-system'],
};

export default meta;

export const Playground = {
  render: () => (
    <div className="flex flex-col gap-6 bg-po-bg p-6">
      <div className="flex flex-col gap-2">
        <span className="text-2xs text-po-dim uppercase tracking-widest">
          launched runs · each row opens its workflow session · at the dock's width
        </span>
        <div className="w-72 rounded-md border border-po-border bg-po-panel p-2">
          <WorkflowsActivitySection {...props(SESSION_ID)} />
        </div>
      </div>

      <div className="flex flex-col gap-2">
        <span className="text-2xs text-po-dim uppercase tracking-widest">idle</span>
        <div className="w-72 rounded-md border border-po-border bg-po-panel p-2">
          <WorkflowsActivitySection {...props(IDLE_SESSION_ID)} />
        </div>
      </div>
    </div>
  ),
};

// The agent of these sessions also started dynamic workflows from code mode.
workflows.update(MIXED_SESSION_ID, (current) => ({
  ...current,
  runs: [
    run({
      runKey: 'release-15',
      displayName: 'release',
      launcherSessionId: MIXED_SESSION_ID,
      position: { job: 'build', step: 'pnpm build' },
    }),
  ],
}));
for (const sessionId of [MIXED_SESSION_ID, DYNAMIC_SESSION_ID])
  dynamicWorkflows.update(sessionId, () => ({
    version: 1,
    revision: 1,
    sessionId,
    runs: [RUNNING_WORKFLOW, MIXED_WORKFLOW],
  }));

/** One Workflows card: YAML runs first, then the dynamic workflows the agent started. */
export const WithDynamicRuns = {
  tags: ['mockup'],
  render: () => (
    <div className="flex flex-col gap-6 bg-po-bg p-6">
      <div className="flex flex-col gap-2">
        <span className="text-2xs text-po-dim uppercase tracking-widest">a YAML run and dynamic workflows</span>
        <div className="w-72 rounded-md border border-po-border bg-po-panel p-2">
          <WorkflowsActivitySection {...props(MIXED_SESSION_ID)} />
        </div>
      </div>

      <div className="flex flex-col gap-2">
        <span className="text-2xs text-po-dim uppercase tracking-widest">dynamic workflows only</span>
        <div className="w-72 rounded-md border border-po-border bg-po-panel p-2">
          <WorkflowsActivitySection {...props(DYNAMIC_SESSION_ID)} />
        </div>
      </div>
    </div>
  ),
};

workflows.update(PENDING_SESSION_ID, (current) => ({
  ...current,
  pendingLaunch: {
    workflowPath: '.po/workflows/release.workflow.yaml',
    line: '/workflow .po/workflows/release.workflow.yaml',
    requestedAt: Date.now() - 25_000,
    knownRuns: [],
  },
  runs: [
    run({
      runKey: 'release-16',
      displayName: 'release',
      launcherSessionId: PENDING_SESSION_ID,
      position: { job: 'build', step: 'pnpm build' },
    }),
    run({
      runKey: 'nightly-15',
      displayName: 'nightly',
      launcherSessionId: PENDING_SESSION_ID,
      executionState: 'paused',
    }),
    run({
      runKey: 'deploy-8',
      displayName: 'deploy',
      launcherSessionId: PENDING_SESSION_ID,
      stage: 'error',
      outcome: 'interrupted',
      waiting: true,
    }),
  ],
}));

function PendingAndControlsFrame({ scheme = 'light' }: { scheme?: 'light' | 'dark' }) {
  return (
    <div className="min-h-screen bg-po-bg p-6 font-sans text-po-text">
      <style>{themeCssText(builtinTheme(scheme === 'dark' ? 'po-nord-dark' : 'po-one-light')!)}</style>
      <div className="w-80 rounded-md border border-po-border bg-po-panel p-2">
        <WorkflowsActivitySection {...props(PENDING_SESSION_ID)} />
      </div>
    </div>
  );
}

export const PendingLaunchAndControls = {
  tags: ['style-system', 'mockup', 'web'],
  render: () => <PendingAndControlsFrame scheme="light" />,
};

export const PendingLaunchAndControlsDark = {
  tags: ['style-system', 'mockup', 'web'],
  render: () => <PendingAndControlsFrame scheme="dark" />,
};
