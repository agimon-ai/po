import { applyTheme, builtinTheme } from '@agimon-ai/po-theme';
/*
 * Plain CSF objects; the style-system renderer resolves the default export by
 * looking for a bare `const meta`, so the export is not named at the point of
 * definition. The props come from the contracts package's own testing fixture
 * rather than a hand-rolled stub, so a change to the slot contract breaks this
 * story at the type level instead of silently drifting.
 */
import { toolMessagePropsFixture } from '@agimon-ai/po-web-dashboard/testing';

import { WorkflowToolMessage } from './WorkflowToolMessage';

/** The tools answer in JSON text blocks, so the fixtures are the payloads themselves. */
const json = (payload: unknown) => ({ content: [{ type: 'text', text: JSON.stringify(payload) }], details: null });
const text = (value: string) => ({ content: [{ type: 'text', text: value }], details: null });

const CATALOG = {
  directory: '.po/workflows',
  page: 1,
  pageSize: 10,
  total: 3,
  totalPages: 1,
  tags: [
    { tag: 'release', count: 2 },
    { tag: 'ci', count: 1 },
  ],
  workflows: [
    { name: 'release', path: '.po/workflows/release.workflow.yaml', description: 'Cut a release', tags: ['release'] },
    { name: 'nightly', path: '.po/workflows/nightly.workflow.yaml', description: 'Nightly checks', tags: ['ci'] },
    { name: 'hotfix', path: '.po/workflows/hotfix.workflow.yaml', description: '', tags: ['release'] },
  ],
};

const STATUS = {
  runKey: 'release-2025-01-14',
  workspace: 'po',
  displayName: 'release',
  stage: 'running',
  runner: 'rmux',
  startedAt: '2025-01-14T09:12:00.000Z',
  position: { job: 'build', step: 'pnpm build' },
  jobs: [{ name: 'build', phase: 'job', status: 'running', steps: [{ name: 'pnpm build', status: 'running' }] }],
};

const FAILED = {
  runKey: 'release-2025-01-13',
  workspace: 'po',
  displayName: 'release',
  stage: 'error',
  outcome: 'failed',
  errorMessage: 'job build exited 1',
  exitCode: 1,
  startedAt: '2025-01-13T21:40:00.000Z',
};

/** What `workflow_tools list-failed` answers with: one summary per failed or interrupted run. */
const FAILED_RUNS = [
  {
    runKey: 'release-2025-01-13',
    workspace: 'po',
    displayName: 'release',
    outcome: 'failed',
    failedJob: 'build',
    updatedAt: '2025-01-13T21:52:10.000Z',
  },
  {
    runKey: 'nightly-2025-01-12',
    workspace: 'po',
    displayName: 'nightly',
    outcome: 'interrupted',
    updatedAt: '2025-01-12T03:04:00.000Z',
  },
];

const LAUNCHED = [
  'Started release in workspace po.',
  'Run key: release-2025-01-14',
  'Next steps for the agent: poll workflow_run status.',
].join('\n');

const props = (overrides: Parameters<typeof toolMessagePropsFixture>[0]) => toolMessagePropsFixture(overrides).props;

/* The card is collapsed until clicked and the renderer only screenshots, so open it from a mount ref. */
const openCard = (node: HTMLDivElement | null) =>
  node?.querySelector<HTMLButtonElement>('[data-testid="tool-expand"]')?.click();

const meta = {
  title: 'Workflow/WorkflowToolMessage',
  component: WorkflowToolMessage,
  tags: ['style-system'],
};

export default meta;

function Cards() {
  return (
    <div className="flex flex-col gap-6 bg-po-bg p-6">
      <div className="flex flex-col gap-2">
        <span className="text-2xs text-po-dim uppercase tracking-widest">list_workflows · the catalog</span>
        <WorkflowToolMessage
          {...props({
            toolName: 'list_workflows',
            args: { directory: '.po/workflows', page: 1, pageSize: 10 },
            result: json(CATALOG),
          })}
        />
      </div>

      <div className="flex flex-col gap-2">
        <span className="text-2xs text-po-dim uppercase tracking-widest">launch_workflow · accepted</span>
        <WorkflowToolMessage
          {...props({
            toolName: 'launch_workflow',
            args: { workflowPath: '.po/workflows/release.workflow.yaml', workspace: 'po', runner: 'rmux' },
            result: text(LAUNCHED),
          })}
        />
      </div>

      <div className="flex flex-col gap-2">
        <span className="text-2xs text-po-dim uppercase tracking-widest">workflow_run · running</span>
        <WorkflowToolMessage
          {...props({
            toolName: 'workflow_run',
            args: { action: 'status', workspace: 'po', runKey: 'release-2025-01-14' },
            result: json(STATUS),
          })}
        />
      </div>

      <div className="flex flex-col gap-2">
        <span className="text-2xs text-po-dim uppercase tracking-widest">workflow_run · a stop asked for</span>
        <WorkflowToolMessage
          {...props({
            toolName: 'workflow_run',
            args: { action: 'stop', workspace: 'po', runKey: 'release-2025-01-14', reason: 'superseded' },
            result: json({ runKey: 'release-2025-01-14', requestedAt: '2025-01-14T09:14:20.000Z' }),
          })}
        />
      </div>

      <div className="flex flex-col gap-2">
        <span className="text-2xs text-po-dim uppercase tracking-widest">workflow_run · a failed run</span>
        <WorkflowToolMessage
          {...props({
            toolName: 'workflow_run',
            args: { action: 'status', workspace: 'po', runKey: 'release-2025-01-13' },
            result: json(FAILED),
          })}
        />
      </div>

      <div className="flex flex-col gap-2">
        <span className="text-2xs text-po-dim uppercase tracking-widest">workflow_tools list-failed · collapsed</span>
        <WorkflowToolMessage
          {...props({
            toolName: 'workflow_tools',
            args: { action: 'list-failed', workspace: 'po' },
            result: json(FAILED_RUNS),
          })}
        />
      </div>

      <div className="flex flex-col gap-2" ref={openCard}>
        <span className="text-2xs text-po-dim uppercase tracking-widest">workflow_tools list-failed · expanded</span>
        <WorkflowToolMessage
          {...props({
            toolName: 'workflow_tools',
            args: { action: 'list-failed', workspace: 'po' },
            result: json(FAILED_RUNS),
          })}
        />
      </div>

      <div className="flex flex-col gap-2">
        <span className="text-2xs text-po-dim uppercase tracking-widest">workflow_tools list-failed · empty</span>
        <WorkflowToolMessage
          {...props({ toolName: 'workflow_tools', args: { action: 'list-failed' }, result: json([]) })}
        />
      </div>

      <div className="flex flex-col gap-2">
        <span className="text-2xs text-po-dim uppercase tracking-widest">failed · the reason alone</span>
        <WorkflowToolMessage
          {...props({
            toolName: 'workflow_run',
            args: { action: 'status', workspace: 'po', runKey: 'release-2025-01-09' },
            result: json({ error: 'No workflow run release-2025-01-09 in workspace po.' }),
            isError: true,
          })}
        />
        <WorkflowToolMessage
          {...props({
            toolName: 'list_workflows',
            args: { directory: '.po/flows' },
            result: json({ error: 'Workflow directory .po/flows does not exist.' }),
            isError: true,
          })}
        />
      </div>

      <div className="flex flex-col gap-2">
        <span className="text-2xs text-po-dim uppercase tracking-widest">running, then failed</span>
        <WorkflowToolMessage
          {...props({
            toolName: 'launch_workflow',
            args: { workflowPath: '.po/workflows/release.workflow.yaml' },
            result: text('Resolving workflow…\nValidating inputs…'),
            running: true,
          })}
        />
        <WorkflowToolMessage
          {...props({
            toolName: 'launch_workflow',
            args: { workflowPath: '.po/workflows/missing.workflow.yaml' },
            result: text('Workflow file not found.\nChecked .po/workflows.'),
            isError: true,
          })}
        />
      </div>
    </div>
  );
}

export const Playground = { tags: ['style-system'], render: () => <Cards /> };

/* The po-plugin preset pins light, so the dark scheme is applied to a wrapper the way the approval dock story does. */
export const Dark = {
  tags: ['style-system'],
  render: () => (
    <div ref={(node) => (node ? applyTheme(builtinTheme('po-nord-dark')!, node) : undefined)}>
      <Cards />
    </div>
  ),
};

export const ScaffoldWorkflow = {
  tags: ['style-system'],
  render: () => (
    <div className="flex flex-col gap-6 bg-po-bg p-6">
      <WorkflowToolMessage
        {...props({
          toolName: 'scaffold_workflow',
          args: { path: '.po/workflows/build.workflow.yml' },
          result: text('Created workflow skeleton: /repo/.po/workflows/build.workflow.yml'),
        })}
      />
      <WorkflowToolMessage
        {...props({
          toolName: 'scaffold_workflow',
          args: { path: '.po/workflows/build.workflow.yml' },
          isError: true,
          result: text('Workflow file already exists. Allow overwrite only when you want to replace it.'),
        })}
      />
    </div>
  ),
};

export const DeleteDefinition = {
  tags: ['style-system', 'mockup'],
  render: () => (
    <div className="flex w-96 max-w-full flex-col gap-6 bg-po-bg p-6" ref={openCard}>
      <WorkflowToolMessage
        {...props({
          toolName: 'workflow_delete_definition',
          args: { source: 'org', key: 'release.workflow.yml' },
          result: json({ source: 'org', key: 'release.workflow.yml', deleted: true }),
        })}
      />
    </div>
  ),
};
