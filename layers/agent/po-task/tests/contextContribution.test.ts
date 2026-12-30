import { describe, expect, it } from 'vitest';

import type { Task } from '../src/models/task';
import {
  ActivePages,
  createTaskContextContribution,
  TASK_CONTEXT_CONTRIBUTION_ID,
  TASK_CONTEXT_CONTRIBUTION_LABEL,
  TASK_CONTEXT_CONTRIBUTION_ORDER,
  TASK_CONTEXT_CONTRIBUTION_SOURCE,
} from '../src/services/contextContribution';

describe('Task context contribution', () => {
  it('renders only active coordination fields from the current in-memory snapshot', () => {
    let tasks: Task[] = [
      {
        id: 8,
        subject: 'Resume implementation',
        description: 'Private implementation detail',
        activeForm: 'Implementing runtime state',
        status: 'in_progress',
        owner: 'main',
        blockedBy: [4],
        metadata: { secret: 'do not expose' },
        delegation: {
          requestId: 'request-8',
          agent: 'worker',
          state: 'failed',
          result: { status: 'failed', error: 'worker stopped', output: 'private delegated output' },
        },
      },
      { id: 9, subject: 'Finished task', description: 'old detail', status: 'completed' },
      { id: 4, subject: 'Blocker', status: 'deleted' },
    ];
    const contribution = createTaskContextContribution(() => tasks);

    expect(contribution).toMatchObject({
      source: TASK_CONTEXT_CONTRIBUTION_SOURCE,
      id: TASK_CONTEXT_CONTRIBUTION_ID,
      label: TASK_CONTEXT_CONTRIBUTION_LABEL,
      order: TASK_CONTEXT_CONTRIBUTION_ORDER,
    });
    expect(contribution.snapshot()).toBe(
      '1 active · page 1/1 · 1 shown · 0 off-page · 1 working · 0 ready · 0 next · 0 blocked · 0 due · 0 satisfied · 1 completed hidden\n- #8 [in_progress] Resume implementation | active: Implementing runtime state | owner: main | delegation: worker (failed) | error: worker stopped',
    );
    expect(contribution.unstable_prompt?.()).toBe(contribution.snapshot());
    expect(contribution.snapshot()).not.toContain('Private implementation detail');
    expect(contribution.snapshot()).not.toContain('do not expose');
    expect(contribution.snapshot()).not.toContain('private delegated output');
    expect(contribution.snapshot()).not.toContain('Finished task');

    tasks = [{ id: 10, subject: 'Replacement snapshot', status: 'pending' }];
    expect(contribution.snapshot()).toBe(
      '1 active · page 1/1 · 1 shown · 0 off-page · 0 working · 1 ready · 0 next · 0 blocked · 0 due · 0 satisfied\n- #10 [pending] Replacement snapshot',
    );
    expect(contribution.unstable_prompt?.()).toBe(contribution.snapshot());
    tasks = [{ id: 10, subject: 'Replacement snapshot', status: 'completed' }];
    expect(contribution.unstable_prompt?.()).toBeUndefined();
    expect(contribution.snapshot()).toBe('(no active tasks)');
  });

  it('reports an explicit empty snapshot instead of omitting Task state', () => {
    expect(createTaskContextContribution(() => []).snapshot()).toBe('(no active tasks)');
  });

  it('marks standing work with its run history', () => {
    const routine: Task = {
      id: 3,
      subject: 'Check inbox',
      status: 'pending',
      timebox: { window: '1d', target: 2, anchor: '2026-11-20T00:00:00.000Z', zone: 'Australia/Sydney' },
      runs: { total: 4, lastDoneAt: '2026-11-24T02:00:00.000Z', window: 5, count: 2 },
    };

    expect(
      createTaskContextContribution(
        () => [routine],
        () => Date.parse('2026-11-24T06:00:00.000Z'),
      ).snapshot(),
    ).toBe(
      '1 active · page 1/1 · 1 shown · 0 off-page · 0 working · 1 ready · 0 next · 0 blocked · 0 due · 1 satisfied\n- #3 [pending] Check inbox | standing 2 per 1d, 2/2 this window, done, 4 total, last 2026-11-24T02:00:00.000Z',
    );
  });
});

describe('task board blockers', () => {
  it('hides finished blockers and flags failed ones without reading the clock', () => {
    const tasks: Task[] = [
      { id: 1, subject: 'Done', status: 'completed' },
      { id: 2, subject: 'Broke', status: 'failed' },
      { id: 3, subject: 'Waits', status: 'pending', blockedBy: [1, 2] },
      { id: 4, subject: 'Free', status: 'pending', blockedBy: [1] },
    ];

    expect(createTaskContextContribution(() => tasks).snapshot()).toBe(
      [
        '3 active · page 1/1 · 3 shown · 0 off-page · 0 working · 1 ready · 1 next · 1 blocked · 0 due · 0 satisfied · 1 completed hidden',
        '- #2 [failed] Broke',
        '- #4 [pending] Free',
        '- #3 [pending] Waits | blocked by: 2 | (blocked by failed #2)',
      ].join('\n'),
    );
  });
});

it('pages 1001 active tasks after prerequisites, with stable handles and labelled refresh', () => {
  const tasks: Task[] = Array.from({ length: 1001 }, (_, i) => ({ id: i + 1, subject: String(i), status: 'pending' }));
  tasks[0]!.blockedBy = [1001];
  tasks[1000]!.status = 'failed';
  tasks[1000]!.updatedAt = '2026-01-01T12:00:00Z';
  const pages = new ActivePages();
  const first = pages.page(tasks);
  expect(first).toMatchObject({ total: 1001, blocked: 1, shown: 10, offPage: 991, pages: 101 });
  const context = createTaskContextContribution(() => tasks, Date.now, pages);
  expect(context.snapshot()).toContain(first.continuation);
  expect(context.unstable_prompt?.()).toBe(context.snapshot());
  tasks.push({ id: 1002, status: 'completed', subject: 'unrelated' });
  let page = first;
  const ids = first.tasks.map((t) => t.id);
  while (page.continuation) {
    page = pages.page(tasks, page.continuation);
    expect(page.refreshed).toBeUndefined();
    ids.push(...page.tasks.map((t) => t.id));
  }
  expect(new Set(ids).size).toBe(1001);
  // The failed blocker leads the ready tier; its dependent is a next task after every ready one.
  expect(ids[0]).toBe(1001);
  expect(ids.slice(-2)).toEqual([1000, 1]);
  expect(page.tasks[0]?.failedBlockers).toEqual([1001]);
  expect(new ActivePages().page(tasks, first.continuation).refreshed).toBe(true);
  expect(pages.page(tasks, first.continuation, Date.now() + 1_000_000).refreshed).toBe(true);
  tasks[1000]!.status = 'completed';
  expect(pages.page(tasks, first.continuation)).toMatchObject({ page: 1, refreshed: true, blocked: 0 });
});
it('prioritizes in progress and due peers and bounds blocker lists', () => {
  const tasks: Task[] = Array.from({ length: 12 }, (_, i) => ({ id: i + 1, subject: String(i), status: 'pending' }));
  tasks[11]!.status = 'in_progress';
  tasks[10]!.timebox = { window: '1d', target: 1, anchor: '2026-01-01T00:00:00Z', zone: 'UTC' };
  tasks[0]!.blockedBy = tasks.slice(1).map((t) => t.id);
  const pages = new ActivePages();
  const first = pages.page(tasks, undefined, Date.parse('2026-01-02T10:00:00Z'));
  expect(first.tasks.slice(0, 2).map((t) => t.id)).toEqual([12, 11]);
  expect(first.due).toBe(1);
  expect(pages.page(tasks, first.continuation, Date.parse('2026-01-02T10:00:01Z')).tasks.at(-1)?.moreBlockers).toBe(3);
});
