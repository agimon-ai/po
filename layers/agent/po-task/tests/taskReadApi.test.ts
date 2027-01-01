import { Value } from 'typebox/value';
import { expect, it } from 'vitest';

import { emptyDocument } from '../src/models/task';
import { TaskReadPageSchema } from '../src/schemas/apiContracts';
import { taskProjectionCache } from '../src/services/taskProjection';
import { createTaskHandler } from '../src/services/taskReadApi';

function fixture() {
  const doc = emptyDocument();
  doc.rev = 7;
  for (let id = 1; id <= 60; id++)
    doc.tasks.push({ id, subject: 'task ' + id, status: id > 20 ? 'completed' : 'pending' });
  doc.tasks[0]!.blockedBy = [19, 20, 21, 61, 62];
  doc.tasks[1]!.blockedBy = [20];
  doc.tasks[19]!.status = 'failed';
  doc.tasks[19]!.description = 'details';
  doc.tasks[18]!.subject = 's'.repeat(700);
  doc.tasks[18]!.description = 'd'.repeat(7000);
  doc.tasks[18]!.metadata = { focus: { day: '2026-01-01', rank: 1, hidden: true }, private: true };
  doc.tasks[19]!.delegation = {
    agent: 'worker',
    requestId: 'private',
    state: 'failed',
    runId: 'run',
    result: { status: 'failed', error: 'private' },
  };
  doc.tasks.push(
    { id: 61, subject: 'gone', status: 'deleted' },
    {
      id: 63,
      subject: 'daily',
      status: 'pending',
      timebox: { target: 1, window: '1d', zone: 'UTC', anchor: '2026-01-01T00:00:00Z' },
    },
  );
  const project = taskProjectionCache();
  let graph = project(doc);
  const handler = createTaskHandler(async () => graph);
  const get = async (path: string, status = 200) => {
    const response = await handler.fetch(new Request('https://local/tasks' + path));
    expect(response.status).toBe(status);
    expect(response.headers.get('cache-control')).toContain('no-store');
    return response.json();
  };
  const page = async (path: string) => {
    const data = await get(path);
    Value.Assert(TaskReadPageSchema, data);
    return data;
  };
  return {
    doc,
    project,
    get,
    page,
    advance() {
      graph = project({ ...doc, rev: 8 });
    },
  };
}

it('reads off-page detail, unresolved blockers and inverse dependants without moving another viewer', async () => {
  const { get, page } = fixture();
  const [history, active, recurring] = await Promise.all([
    page('?group=completed'),
    page('?group=active&limit=1'),
    page('?group=recurring'),
  ]);
  expect(history.items).toHaveLength(20);
  expect(history.total).toBe(40);
  expect(active.items).toEqual([
    {
      id: 20,
      subject: 'task 20',
      status: 'failed',
      blockedBy: [],
      delegation: { agent: 'worker', state: 'failed', runId: 'run' },
    },
  ]);
  expect(recurring.items.map((t) => t.id)).toEqual([63]);
  const detail = await get('/20');
  expect(JSON.stringify(detail)).not.toContain('private');
  expect(await get('/19')).toMatchObject({
    task: {
      subject: 's'.repeat(700),
      description: 'd'.repeat(7000),
      metadata: { focus: { day: '2026-01-01', rank: 1 } },
    },
  });
  expect(detail).toMatchObject({
    task: { description: 'details' },
    blockerCount: 0,
    dependantCount: 2,
    generation: active.generation,
  });
  const blockers = await page('/1/relations?direction=blockers&limit=1');
  expect(blockers.total).toBe(2);
  expect((await page('/1/relations?direction=blockers&cursor=' + blockers.next)).items.map((t) => t.id)).toEqual([20]);
  expect((await page('/20/relations?direction=dependants')).items.map((t) => t.id)).toEqual([1, 2]);
  expect(await get('/20/relations?direction=dependants&cursor=' + blockers.next, 409)).toEqual({
    error: 'stale_cursor',
  });
  expect((await page('?group=completed&cursor=' + history.next)).items[0]?.id).toBe(40);
  expect((await page('?group=active&cursor=' + active.next)).items[0]?.id).toBe(1);
});

it('fences cursors across origins, sessions, revisions and same-revision replacements', async () => {
  const { page, get, advance, project, doc } = fixture();
  const first = await page('?group=completed');
  const next = '?group=completed&cursor=' + first.next;
  expect(await get('?group=active&cursor=' + first.next, 409)).toEqual({ error: 'stale_cursor' });
  expect(await fixture().get(next, 409)).toEqual({ error: 'stale_cursor' });
  expect(project(structuredClone(doc))).toBe(project(doc));
  advance();
  expect((await page('?group=completed')).generation).toBe(first.generation);
  expect(await get(next, 409)).toEqual({ error: 'stale_cursor' });
  const replacement = project({ ...doc, rev: 8, tasks: [] });
  expect(replacement.generation).not.toBe(first.generation);
  expect(project(emptyDocument()).generation).not.toBe(replacement.generation);
});

it('rejects malformed or foreign selectors and distinguishes missing from unavailable', async () => {
  const { get } = fixture();
  for (const path of [
    '/0',
    '/1?sessionId=other',
    '?group=active&path=/tmp',
    '?group=active&group=completed',
    '?group=invalid',
    '?group=active&limit=51',
    '?group=active&limit=0',
    '?group=active&cursor=bad',
    '/2/relations?direction=bad',
    '/9007199254740992',
  ])
    expect(await get(path, 400)).toEqual({ error: 'invalid' });
  expect(await get('/61', 404)).toEqual({ error: 'missing' });
  const unavailable = await createTaskHandler(async () => undefined).fetch(new Request('https://local/tasks/1'));
  expect(unavailable.status).toBe(503);
  expect(await unavailable.json()).toEqual({ error: 'unavailable' });
});

it('projects completion stamps and legacy coverage without exposing internal attribution', async () => {
  const { doc, advance, page, get } = fixture();
  const completedAt = '2026-01-01T00:00:00.000Z';
  const stamp = { completedAt, completionTransitionId: 'transition' };
  Object.assign(doc.tasks[59]!, stamp);
  doc.completionEvents = [
    {
      taskId: 60,
      transitionId: 'transition',
      occurredAt: completedAt,
      kind: 'task_completed',
      workspaceId: 'private',
      sessionId: 'private',
      tenureId: 'private',
      positionId: 'private',
    },
  ];
  advance();
  const history = await page('?group=completed');
  expect(history.coverage).toBe('partial');
  expect(history.items[0]).toMatchObject(stamp);
  const detail = await get('/60');
  expect(detail).toMatchObject({ coverage: 'partial', task: stamp });
  expect(JSON.stringify([history, detail])).not.toContain('private');
  expect(await get('/59')).not.toHaveProperty('task.completedAt');
});
