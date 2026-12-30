import type { WorkflowJobView, WorkflowRunView } from '../../../../../../types/webWorkflows';

const SESSION_ID = 'workflow-dock';
const MINUTE_MS = 60_000;
/** A fixed clock keeps both platform stories reproducible. */
const NOW = Date.parse('2026-10-25T12:00:00.000Z');
const ago = (minutes: number): string => new Date(NOW - minutes * MINUTE_MS).toISOString();

const run = (
  overrides: Partial<WorkflowRunView> & Pick<WorkflowRunView, 'runKey' | 'displayName'>,
): WorkflowRunView => ({
  workspace: 'po',
  workflowPath: '.po/workflows/release-hardening.workflow.yaml',
  stage: 'running',
  startedAt: ago(4),
  ownerSessionId: SESSION_ID,
  jobs: [],
  ...overrides,
});

const setup: WorkflowJobView = {
  name: 'setup',
  phase: 'pre',
  status: 'completed',
  startedAt: ago(4),
  endedAt: ago(3.8),
  steps: [{ name: 'install', status: 'completed', startedAt: ago(4), endedAt: ago(3.8) }],
};

const buildRunning: WorkflowJobView = {
  name: 'build',
  phase: 'job',
  status: 'running',
  startedAt: ago(3.8),
  steps: [
    { name: 'plan changes', status: 'completed', startedAt: ago(3.8), endedAt: ago(2.9) },
    {
      name: 'edit token.ts',
      status: 'running',
      group: 'edits',
      ref: { kind: 'session', id: 'step-1' },
      startedAt: ago(1.2),
    },
    {
      name: 'edit session.ts',
      status: 'running',
      group: 'edits',
      ref: { kind: 'session', id: 'step-2' },
      startedAt: ago(1.1),
    },
    { name: 'typecheck', status: 'running', ref: { kind: 'pane', id: 'pane-1' }, startedAt: ago(0.4) },
  ],
};

const pendingTest: WorkflowJobView = {
  name: 'test',
  phase: 'job',
  status: 'pending',
  steps: [
    { name: 'unit tests', status: 'pending' },
    { name: 'browser tests', status: 'pending' },
  ],
};

const pendingRelease: WorkflowJobView = {
  name: 'release',
  phase: 'job',
  status: 'pending',
  steps: [{ name: 'publish', status: 'pending' }],
};

const skipped: WorkflowJobView = {
  name: 'release',
  phase: 'job',
  status: 'skipped',
  reason: 'runs only on main',
  steps: [],
};

const running = run({
  runKey: 'release-hardening-14',
  displayName: 'release-hardening',
  position: { job: 'build', step: 'edit token.ts', index: 2, total: 4 },
  jobs: [setup, buildRunning, pendingTest, pendingRelease],
});

/*
 * The same run, but the agents of its two edit steps fanned out with dynamicWorkflow. Their own
 * step ids keep the Playground rows plain; the store is what the step sessions' channels fill.
 */
const fannedOut = run({
  ...running,
  jobs: [
    setup,
    {
      ...buildRunning,
      steps: buildRunning.steps.map((step) =>
        step.ref?.kind === 'session' ? { ...step, ref: { ...step.ref, id: `dynamic-${step.ref.id}` } } : step,
      ),
    },
    pendingTest,
    pendingRelease,
  ],
});
export const DYNAMIC_STEP_IDS = fannedOut.jobs.flatMap((job) =>
  job.steps.flatMap((step) => (step.ref?.kind === 'session' ? [step.ref.id] : [])),
);
const earlier = run({
  runKey: 'release-hardening-13',
  displayName: 'release-hardening (retry)',
  stage: 'completed',
  outcome: 'success',
  startedAt: ago(40),
  finishedAt: ago(28),
});

const failed = run({
  runKey: 'nightly-9',
  displayName: 'nightly',
  stage: 'error',
  outcome: 'failed',
  failedJob: 'test',
  errorMessage: "step 'e2e' exited 1: 3 specs failed in workflows.spec.ts",
  startedAt: ago(22),
  finishedAt: ago(6),
  jobs: [
    { ...setup, startedAt: ago(22), endedAt: ago(21) },
    {
      name: 'build',
      phase: 'job',
      status: 'completed',
      startedAt: ago(21),
      endedAt: ago(12),
      steps: [{ name: 'compile', status: 'completed', startedAt: ago(21), endedAt: ago(12) }],
    },
    {
      name: 'test',
      phase: 'job',
      status: 'failed',
      startedAt: ago(12),
      endedAt: ago(6),
      steps: [
        { name: 'unit', status: 'completed', startedAt: ago(12), endedAt: ago(9) },
        {
          name: 'e2e',
          status: 'failed',
          reason: '3 specs failed in workflows.spec.ts',
          ref: { kind: 'pane', id: 'pane-2' },
          startedAt: ago(9),
          endedAt: ago(6),
        },
      ],
    },
  ],
});

const paused = run({
  runKey: 'migration-3',
  displayName: 'schema-migration',
  executionState: 'paused',
  startedAt: ago(15),
  position: { job: 'migrate', step: 'review plan' },
  jobs: [
    {
      name: 'migrate',
      phase: 'job',
      status: 'paused',
      startedAt: ago(14),
      steps: [
        { name: 'draft plan', status: 'completed', startedAt: ago(14), endedAt: ago(10) },
        { name: 'review plan', status: 'paused', ref: { kind: 'session', id: 'step-3' }, startedAt: ago(10) },
      ],
    },
  ],
});

const succeeded = run({
  runKey: 'hotfix-12',
  displayName: 'hotfix',
  stage: 'completed',
  outcome: 'success',
  startedAt: ago(30),
  finishedAt: ago(18),
  jobs: [
    { ...setup, startedAt: ago(30), endedAt: ago(29) },
    {
      name: 'build',
      phase: 'job',
      status: 'completed',
      startedAt: ago(29),
      endedAt: ago(22),
      steps: [{ name: 'patch', status: 'completed', startedAt: ago(29), endedAt: ago(22) }],
    },
    {
      name: 'test',
      phase: 'job',
      status: 'completed',
      startedAt: ago(22),
      endedAt: ago(18),
      steps: [{ name: 'unit', status: 'completed', startedAt: ago(22), endedAt: ago(18) }],
    },
    skipped,
  ],
});

/*
 * A run parked on the person's approval, as the registry reports it: the error stage with an
 * interrupted outcome, `waiting` set, and the asking step still recorded as running.
 */
const waiting = run({
  runKey: 'deploy-7',
  displayName: 'deploy',
  stage: 'error',
  outcome: 'interrupted',
  waiting: true,
  failedJob: 'deploy',
  errorMessage: 'Waiting for the person\'s approval at "Gate".',
  startedAt: ago(9),
  finishedAt: ago(5),
  jobs: [
    {
      name: 'build',
      phase: 'job',
      status: 'completed',
      startedAt: ago(9),
      endedAt: ago(7),
      steps: [{ name: 'Build', status: 'completed', startedAt: ago(9), endedAt: ago(7) }],
    },
    {
      name: 'deploy',
      phase: 'job',
      status: 'running',
      startedAt: ago(7),
      steps: [
        { name: 'Prepare', status: 'completed', startedAt: ago(7), endedAt: ago(6) },
        { name: 'Gate', status: 'running', ref: { kind: 'session', id: 'step-4' }, startedAt: ago(6) },
        { name: 'Finish', status: 'pending' },
      ],
    },
  ],
});
const starting = run({
  runKey: 'docs-2',
  displayName: 'docs-refresh',
  startedAt: ago(0.2),
  jobs: [{ name: 'docs', phase: 'job', status: 'pending', steps: [{ name: 'refresh docs', status: 'pending' }] }],
});

// Shared web/native target data. Exact invocation identity comes from the child journal.
export const nestedRun: WorkflowRunView = {
  ...running,
  jobs: [
    running.jobs[0]!,
    { ...running.jobs[1]!, steps: [running.jobs[1]!.steps[0]!] },
    running.jobs[3]!,
    {
      name: 'review-api:inv-api',
      phase: 'job',
      status: 'completed',
      steps: [{ name: 'Check API changes', status: 'completed' }],
    },
    {
      name: 'review-ui:inv-ui',
      phase: 'job',
      status: 'running',
      steps: [{ name: 'Check interface', status: 'running' }],
    },
  ],
  children: [
    {
      lead: 'build',
      continuations: 0,
      maxContinuations: 3,
      criteria: [],
      invocations: [
        {
          invocationId: 'inv-api',
          job: 'review-api',
          state: 'completed',
          sessionIds: ['review-api-session'],
          startedAt: running.startedAt,
          endedAt: running.startedAt,
        },
        {
          invocationId: 'inv-ui',
          job: 'review-ui',
          state: 'running',
          sessionIds: ['review-ui-session'],
          startedAt: running.startedAt,
        },
      ],
    },
  ],
};
export const nestedFailedRun: WorkflowRunView = {
  ...nestedRun,
  jobs: nestedRun.jobs.map((job) =>
    job.name === 'review-ui:inv-ui'
      ? {
          ...job,
          status: 'failed',
          steps: [{ name: 'Check interface', status: 'failed', reason: 'Button label is clipped at narrow widths.' }],
        }
      : job,
  ),
};

export { SESSION_ID, NOW, running, earlier, failed, paused, waiting, succeeded, starting, fannedOut };

/** The launch and one step both named a choice the workflow does not declare; a second step named no preset. */
export const SELECTION_FALLBACKS: WorkflowRunView['selectionWarnings'] = [
  { code: 'WORKFLOW_CHOICE_FALLBACK', resolution: 'default', location: 'launch.choice' },
  { code: 'WORKFLOW_CHOICE_FALLBACK', resolution: 'default', location: 'step.choice' },
  { code: 'WORKFLOW_IMPLICIT_PRESET', resolution: 'implicit-preset' },
];
