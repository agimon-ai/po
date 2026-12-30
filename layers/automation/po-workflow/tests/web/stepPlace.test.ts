import { describe, expect, it } from 'vitest';

import { stepPlace } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/stepPlace';
import type { WorkflowRunView } from '../../src/types/webWorkflows';

const run = (runKey: string, startedAt: string, refs: Record<string, string>): WorkflowRunView => ({
  runKey,
  workspace: 'default',
  displayName: runKey,
  workflowPath: `/w/${runKey}.workflow.yml`,
  stage: 'running',
  startedAt,
  ownerSessionId: 'owner',
  jobs: [
    {
      name: 'brief',
      phase: 'job',
      status: 'running',
      steps: Object.entries(refs).map(([name, id]) => ({
        name,
        status: 'running' as const,
        ref: { kind: name === 'shell' ? 'pane' : 'session', id },
      })),
    },
  ],
});

describe('stepPlace', () => {
  it('finds the exact step a session ran as, never a pane or another session', () => {
    const runs = [run('briefs', '2026-11-13T00:00:00Z', { lead: 'step-a', review: 'step-b', shell: 'step-a' })];
    expect(stepPlace(runs, 'step-b')).toMatchObject({ job: 'brief', step: 'review', run: { runKey: 'briefs' } });
    expect(stepPlace(runs, 'nobody')).toBeUndefined();
    expect(stepPlace(runs, null)).toBeUndefined();
  });

  it('prefers the latest run when a stale record names the same session', () => {
    const runs = [run('old', '2026-11-12T00:00:00Z', { lead: 's' }), run('new', '2026-11-13T00:00:00Z', { lead: 's' })];
    expect(stepPlace(runs, 's')?.run.runKey).toBe('new');
  });
});
