import type { FileItem } from '@agimon-ai/po-web-components';

import type { WorkflowJobView, WorkflowRunView } from '../../../../../../types/webWorkflows';

export const ARTIFACT_STORY_SESSION = 'workflow-artifacts-story';
export const ARTIFACT_STORY_NOW = new Date(2026, 9, 22, 16, 40).getTime();
const MINUTE = 60000;

const file = (path: string, minutesAgo: number, size = 4200): FileItem => ({
  path: `workflows/default/${path}`,
  name: path.split('/').at(-1)!,
  size,
  modifiedAt: ARTIFACT_STORY_NOW - minutesAgo * MINUTE,
});
const job = (name: string, status: WorkflowJobView['status'], artifacts: string[]): WorkflowJobView => ({
  name,
  phase: 'job',
  status,
  steps: [],
  artifacts,
});
const run = (runKey: string, minutesAgo: number, overrides: Partial<WorkflowRunView>): WorkflowRunView => ({
  runKey,
  workspace: 'default',
  displayName: runKey,
  workflowName: 'Blog post',
  workflowPath: 'automations/workflows/blog-post.workflow.yml',
  stage: 'running',
  startedAt: new Date(ARTIFACT_STORY_NOW - minutesAgo * MINUTE).toISOString(),
  jobs: [],
  ...overrides,
});

export const ARTIFACT_STORY_RUNS: WorkflowRunView[] = [
  run('blog-post-pure-lake', 120, { stage: 'error', failedJob: 'research' }),
  run('blog-post-neat-gale', 215, { stage: 'error', failedJob: 'draft' }),
  run('blog-post-gray-peak', 24, {
    jobs: [
      job('research', 'completed', ['RESEARCH.md']),
      job('write', 'running', ['DRAFT.md']),
      job('publish', 'pending', ['PUBLISH_PACKS.md', 'PUBLISH_SUMMARY.md']),
    ],
  }),
  run('content-briefs-neat-palm', 1140, { stage: 'completed', outcome: 'success', workflowName: 'Content briefs' }),
  run('startup-check-rare-lynx', 1300, { stage: 'error', stoppedByUser: true, workflowName: 'Startup check' }),
];
/** Undeclared results, the engine's own files, older versions and the blank placeholders a run starts with. */
export const ARTIFACT_STORY_ITEMS: FileItem[] = [
  file('blog-post-gray-peak/DRAFT.md', 1),
  file('blog-post-gray-peak/SEO_REPORT.md', 6),
  file('blog-post-gray-peak/METRICS.md', 9),
  file('blog-post-gray-peak/OUTLINE.md', 14),
  file('blog-post-gray-peak/RESEARCH.md', 18),
  file('blog-post-gray-peak/PUBLISH_PACKS.md', 24, 0),
  file('blog-post-gray-peak/engine.log', 1),
  file('blog-post-gray-peak/steps.ndjson', 2),
  file('blog-post-gray-peak/changelog.md', 3),
  file('blog-post-gray-peak/context.md', 24),
  file('blog-post-gray-peak/history/r001/DRAFT.md', 8),
  ...['blog-post-pure-lake', 'blog-post-neat-gale'].flatMap((key, index) => [
    file(`${key}/engine.log`, 110 + index * 100),
    file(`${key}/steps.ndjson`, 111 + index * 100),
    file(`${key}/context.md`, 120 + index * 95),
    file(`${key}/DRAFT.md`, 120 + index * 95, 0),
  ]),
  file('content-briefs-neat-palm/TASK_LIST.md', 1130),
  file('content-briefs-neat-palm/TASKS.json', 1131),
];
