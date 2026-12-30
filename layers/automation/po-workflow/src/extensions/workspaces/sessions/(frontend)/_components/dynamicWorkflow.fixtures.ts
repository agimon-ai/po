import type {
  DynamicWorkflowItem,
  DynamicWorkflowPhase,
  DynamicWorkflowRun,
  DynamicWorkflowShape,
  DynamicWorkflowStatus,
} from '../../../../../types/dynamicWorkflow';

export const FIXTURE_NOW = 1_800_000_090_000;
const START = FIXTURE_NOW - 90_000;
const leaf = (key: string, label: string): DynamicWorkflowShape => ({ key, label, kind: 'step', children: [] });
const shape: DynamicWorkflowShape = {
  key: 'root',
  kind: 'sequence',
  label: 'Research',
  children: [
    leaf('plan', 'plan'),
    {
      key: 'prepare',
      kind: 'parallel',
      label: 'Prepare',
      children: [leaf('gather-sources', 'gather-sources'), leaf('fetch-prices', 'fetch-prices')],
    },
    {
      key: 'assets',
      kind: 'foreach',
      label: 'asset',
      children: [
        {
          key: 'item',
          kind: 'sequence',
          label: 'Research',
          children: [leaf('gather', 'gather'), leaf('check', 'check')],
        },
      ],
    },
    {
      key: 'decision',
      kind: 'branch',
      label: 'Branch',
      children: [leaf('report-failures', 'report-failures'), leaf('summarize', 'summarize')],
    },
  ],
};

function phase(key: string, label: string, status: DynamicWorkflowStatus, index: number): DynamicWorkflowPhase {
  const started = status !== 'pending' && status !== 'skipped';
  return {
    key,
    label,
    status,
    executionStatus: status,
    ...(started ? { startedAt: START + index * 3000 } : {}),
    ...(started && status !== 'running' ? { finishedAt: START + 25_000 + index * 3000 } : {}),
    agents: started
      ? [
          {
            runId: `child-${index}-${key}`,
            status:
              status === 'failed'
                ? 'failed'
                : status === 'stopped'
                  ? 'stopped'
                  : status === 'running'
                    ? 'running'
                    : 'completed',
          },
        ]
      : [],
  };
}

const item = (
  index: number,
  gather: DynamicWorkflowStatus,
  review: DynamicWorkflowStatus,
  status: DynamicWorkflowStatus,
): DynamicWorkflowItem => ({
  key: `asset-${index}`,
  label: `Asset ${index + 1}`,
  index,
  status,
  phases: [
    {
      ...phase('gather', 'gather', gather, index),
      ...(gather !== 'pending'
        ? { startedAt: START + 20_000, ...(gather !== 'running' ? { finishedAt: START + 62_000 } : {}) }
        : {}),
    },
    {
      ...phase('check', 'check', review, index),
      ...(review !== 'pending'
        ? { startedAt: START + 72_000, ...(review !== 'running' ? { finishedAt: START + 80_000 } : {}) }
        : {}),
    },
  ],
});

export const RUNNING_WORKFLOW: DynamicWorkflowRun = {
  key: 'asset-research-run-1',
  workflowId: 'asset-research',
  label: 'Research six assets',
  status: 'running',
  executionStatus: 'running',
  startedAt: START,
  shape,
  groups: [
    {
      key: 'root-group',
      label: 'Research',
      total: 1,
      truncated: false,
      counts: { pending: 0, running: 1, completed: 0, failed: 0, stopped: 0, skipped: 0 },
      items: [
        {
          key: 'root-item',
          label: 'Research',
          index: 0,
          status: 'running',
          phases: [
            { ...phase('plan', 'plan', 'completed', 0), finishedAt: START + 4000 },
            {
              ...phase('gather-sources', 'gather-sources', 'completed', 0),
              startedAt: START + 4000,
              finishedAt: START + 16000,
            },
            {
              ...phase('fetch-prices', 'fetch-prices', 'completed', 0),
              startedAt: START + 4000,
              finishedAt: START + 13000,
            },
            phase('report-failures', 'report-failures', 'pending', 0),
            phase('summarize', 'summarize', 'pending', 0),
          ],
        },
      ],
    },
    {
      key: 'root-item/assets',
      label: 'Assets',
      concurrency: 3,
      total: 6,
      truncated: false,
      counts: { pending: 2, running: 3, completed: 1, failed: 0, stopped: 0, skipped: 0 },
      items: [
        item(0, 'completed', 'completed', 'completed'),
        item(1, 'completed', 'running', 'running'),
        item(2, 'running', 'pending', 'running'),
        item(3, 'completed', 'running', 'running'),
        item(4, 'pending', 'pending', 'pending'),
        item(5, 'pending', 'pending', 'pending'),
      ],
    },
  ],
};

export const MIXED_WORKFLOW: DynamicWorkflowRun = {
  ...RUNNING_WORKFLOW,
  key: 'mixed-run',
  label: 'Audit pricing pages',
  status: 'failed',
  executionStatus: 'completed',
  finishedAt: FIXTURE_NOW,
  shape: {
    key: 'assets',
    kind: 'foreach',
    label: 'Assets',
    children: [
      {
        key: 'item',
        kind: 'sequence',
        label: 'Research',
        children: [
          {
            key: 'sources',
            kind: 'parallel',
            label: 'Compare sources',
            children: [leaf('facts', 'Facts'), leaf('risks', 'Risks')],
          },
          {
            key: 'decision',
            kind: 'branch',
            label: 'Review decision',
            children: [leaf('review', 'Review'), leaf('archive', 'Archive')],
          },
        ],
      },
    ],
  },
  groups: [
    {
      key: 'root-item/assets',
      label: 'Assets',
      concurrency: 3,
      total: 8,
      truncated: false,
      counts: { pending: 0, running: 0, completed: 7, failed: 1, stopped: 0, skipped: 0 },
      items: Array.from({ length: 8 }, (_, index) => index).map((index) => ({
        key: `mixed-${index}`,
        label: `Asset ${index + 1}`,
        index,
        status: index === 1 ? 'failed' : 'completed',
        phases: [
          phase('facts', 'Facts', 'completed', index),
          {
            ...phase('risks', 'Risks', index === 1 ? 'failed' : 'completed', index),
            executionStatus: 'completed',
            ...(index === 1
              ? { error: 'The source-checking agent failed. The workflow continued with the available results.' }
              : {}),
          },
          phase('review', 'Review', 'completed', index),
          phase('archive', 'Archive', 'skipped', index),
        ],
      })),
    },
  ],
};

export const STOPPED_WORKFLOW: DynamicWorkflowRun = {
  ...RUNNING_WORKFLOW,
  key: 'stopped-run',
  label: 'Research paused by Po',
  status: 'stopped',
  executionStatus: 'stopped',
  finishedAt: FIXTURE_NOW,
  groups: RUNNING_WORKFLOW.groups.map((group) => ({
    ...group,
    counts:
      group.concurrency === undefined
        ? { pending: 0, running: 0, completed: 0, failed: 0, stopped: 1, skipped: 0 }
        : { pending: 0, running: 0, completed: 1, failed: 0, stopped: 3, skipped: 2 },
    items: group.items.map((row) => ({
      ...row,
      status: row.status === 'completed' ? 'completed' : row.status === 'pending' ? 'skipped' : 'stopped',
      phases: row.phases.map((entry) => ({
        ...entry,
        status: entry.status === 'running' ? 'stopped' : entry.status === 'pending' ? 'skipped' : entry.status,
        executionStatus: entry.status === 'running' ? 'stopped' : entry.status === 'pending' ? 'skipped' : entry.status,
        ...(entry.status === 'running' ? { finishedAt: FIXTURE_NOW } : {}),
        agents: entry.agents.map((agent) => ({
          ...agent,
          status: agent.status === 'running' ? 'stopped' : agent.status,
        })),
      })),
    })),
  })),
};

export const LONG_LABEL_WORKFLOW: DynamicWorkflowRun = {
  ...RUNNING_WORKFLOW,
  label: 'Research the customer-facing accessibility and internationalisation requirements for the next release',
  groups: RUNNING_WORKFLOW.groups.map((group) =>
    group.concurrency === undefined
      ? group
      : {
          ...group,
          label: 'Customer-facing applications and shared workspace integrations',
          items: group.items.slice(0, 2).map((row) => ({
            ...row,
            label: `Asset ${row.index + 1}: customer-support/knowledge-base/internationalisation/accessibility-review`,
          })),
          total: 2,
          counts: { pending: 0, running: 1, completed: 1, failed: 0, stopped: 0, skipped: 0 },
        },
  ),
};
