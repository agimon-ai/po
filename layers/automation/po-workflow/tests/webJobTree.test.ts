import { describe, expect, it } from 'vitest';

import { buildJobTree } from '../src/extensions/workspaces/sessions/(frontend)/_lib/jobTree';
import type { WorkflowJobView, WorkflowRunView } from '../src/types/webWorkflows';

function job(name: string, status: WorkflowJobView['status'], steps = 1): WorkflowJobView {
  return {
    name,
    phase: 'job',
    status,
    steps: Array.from({ length: steps }, (_, index) => ({
      name: `step-${index + 1}`,
      status,
    })),
  };
}

function makeRun(overrides: Partial<WorkflowRunView>): WorkflowRunView {
  return {
    workspace: 'ws',
    runKey: 'r1',
    displayName: 'Test run',
    stage: 'running',
    jobs: [],
    ...overrides,
  } as WorkflowRunView;
}

describe('buildJobTree', () => {
  it('groups child invocations under their lead job and tracks unattached and duplicate names', () => {
    const run = makeRun({
      jobs: [
        job('lead', 'running'),
        job('worker:inv-1', 'completed'),
        job('worker:inv-2', 'running'),
        job('deploy', 'pending'),
      ],
      children: [
        {
          lead: 'lead',
          continuations: 0,
          maxContinuations: 3,
          criteria: [],
          invocations: [
            {
              invocationId: 'inv-1',
              job: 'worker',
              state: 'completed',
              sessionIds: [],
              startedAt: '2026-01-01T00:00:00Z',
            },
            {
              invocationId: 'inv-2',
              job: 'worker',
              state: 'running',
              sessionIds: [],
              startedAt: '2026-01-01T00:01:00Z',
            },
          ],
        },
        {
          lead: 'missing-lead',
          continuations: 0,
          maxContinuations: 3,
          criteria: [],
          invocations: [
            {
              invocationId: 'inv-orphan',
              job: 'orphan',
              state: 'failed',
              sessionIds: [],
              startedAt: '2026-01-01T00:02:00Z',
            },
          ],
        },
      ],
    });

    const tree = buildJobTree(run);
    expect(tree.roots.map((entry) => entry.name)).toEqual(['lead', 'deploy']);
    expect(tree.childrenOf('lead').map((entry) => entry.name)).toEqual(['worker:inv-1', 'worker:inv-2']);
    expect(tree.reachable.has('worker:inv-1')).toBe(true);
    expect(tree.reachable.has('worker:inv-2')).toBe(true);
    expect(tree.unattached.map((entry) => entry.name)).toEqual(['orphan:inv-orphan']);
    expect(tree.duplicateNames.size).toBe(0);
  });

  it('auto-collapses settled jobs only when 4+ jobs exist and the run is not fully settled', () => {
    const shortRun = makeRun({
      jobs: [job('a', 'completed'), job('b', 'running'), job('c', 'pending')],
    });
    expect(buildJobTree(shortRun).defaultCollapsed({ job: 'b', step: 'step-1' }).size).toBe(0);

    const longRunning = makeRun({
      jobs: [job('setup', 'completed'), job('lint', 'skipped'), job('build', 'completed'), job('deploy', 'running')],
    });
    const collapsed = buildJobTree(longRunning).defaultCollapsed({ job: 'deploy', step: 'step-1' });
    expect([...collapsed].sort()).toEqual(['build', 'lint', 'setup']);

    const allDone = makeRun({
      stage: 'completed',
      jobs: [job('a', 'completed'), job('b', 'completed'), job('c', 'completed'), job('d', 'skipped')],
    });
    expect(buildJobTree(allDone).defaultCollapsed().size).toBe(0);
  });

  it('never auto-collapses a settled parent that owns an active descendant or current job', () => {
    const run = makeRun({
      jobs: [
        job('prep', 'completed'),
        job('lead', 'completed'),
        job('worker:inv-1', 'running'),
        job('verify', 'pending'),
      ],
      children: [
        {
          lead: 'lead',
          continuations: 0,
          maxContinuations: 3,
          criteria: [],
          invocations: [
            {
              invocationId: 'inv-1',
              job: 'worker',
              state: 'running',
              sessionIds: [],
              startedAt: '2026-01-01T00:00:00Z',
            },
          ],
        },
      ],
    });

    const collapsed = buildJobTree(run).defaultCollapsed({ job: 'worker:inv-1', step: 'step-1' });
    expect(collapsed.has('prep')).toBe(true);
    expect(collapsed.has('lead')).toBe(false);
    expect(collapsed.has('worker:inv-1')).toBe(false);
  });

  it('terminates safely on cyclic parent/child ownership and flags duplicate invocation names', () => {
    const run = makeRun({
      jobs: [job('a:1', 'running'), job('b:1', 'running')],
      children: [
        {
          lead: 'a:1',
          continuations: 0,
          maxContinuations: 3,
          criteria: [],
          invocations: [
            { invocationId: '1', job: 'b', state: 'running', sessionIds: [], startedAt: '2026-01-01T00:00:00Z' },
            { invocationId: '1', job: 'b', state: 'running', sessionIds: [], startedAt: '2026-01-01T00:01:00Z' },
          ],
        },
        {
          lead: 'b:1',
          continuations: 0,
          maxContinuations: 3,
          criteria: [],
          invocations: [
            { invocationId: '1', job: 'a', state: 'running', sessionIds: [], startedAt: '2026-01-01T00:00:00Z' },
          ],
        },
      ],
    });

    const tree = buildJobTree(run);
    expect(tree.roots).toEqual([]);
    expect(tree.duplicateNames.has('b:1')).toBe(true);
    expect(tree.unattached.length).toBe(3);
  });
});
