import { describe, expect, it } from 'vitest';

import { applyTaskMutation, MAX_UPSERT_ITEMS } from '../src/exports/storeReducer';
import {
  emptyDocument,
  standingReviewToken,
  type TaskDocument,
  type TaskItemMutation,
} from '../src/exports/storeTypes';

const NOW = '2026-07-31T00:00:00.000Z';

/** Seeds through a single batch, so every fixture also exercises batch id allocation. */
function documentWith(subjects: string[]): TaskDocument {
  return applyTaskMutation(emptyDocument(), 'upsert', { tasks: subjects.map((subject) => ({ subject })) }, NOW)
    .document;
}

function upsert(document: TaskDocument, tasks: TaskItemMutation[]) {
  return applyTaskMutation(document, 'upsert', { tasks }, NOW);
}

/** The unprefixed message of the entry at `index`, or undefined if it did not fail. */
function failureAt(op: unknown, index: number): string | undefined {
  const items = (op as { items?: Array<{ index: number; kind: string; message?: string }> }).items ?? [];
  const item = items.find((candidate) => candidate.index === index);
  return item?.kind === 'failed' ? item.message : undefined;
}

describe('applyTaskMutation upsert creates', () => {
  it('assigns sequential ids and pending status', () => {
    const document = documentWith(['first', 'second']);

    expect(document.tasks.map((task) => [task.id, task.subject, task.status])).toEqual([
      [1, 'first', 'pending'],
      [2, 'second', 'pending'],
    ]);
    expect(document.nextId).toBe(3);
  });

  it('reports each created entry with its id and index', () => {
    const result = upsert(emptyDocument(), [{ subject: 'first' }, { subject: 'second' }]);

    expect(result.op).toEqual({
      kind: 'upsert',
      applied: 2,
      failed: 0,
      items: [
        { index: 0, kind: 'created', id: 1, subject: 'first', status: 'pending' },
        { index: 1, kind: 'created', id: 2, subject: 'second', status: 'pending' },
      ],
    });
  });

  it('rejects a blank subject', () => {
    const result = upsert(emptyDocument(), [{ subject: '   ' }]);

    expect(failureAt(result.op, 0)).toBe('subject must not be blank');
    expect(result.op).toMatchObject({ applied: 0, failed: 1 });
  });

  it('rejects a missing subject', () => {
    const result = upsert(emptyDocument(), [{ description: 'no subject' }]);

    expect(failureAt(result.op, 0)).toBe('subject is required when the entry has no id');
  });

  it('rejects blockedBy pointing at a missing task', () => {
    const result = upsert(emptyDocument(), [{ subject: 'a', blockedBy: [9] }]);

    expect(failureAt(result.op, 0)).toBe('blockedBy: #9 not found');
  });

  it('honours a starting status other than pending', () => {
    const result = upsert(emptyDocument(), [{ subject: 'a', status: 'in_progress', activeForm: 'doing a' }]);

    expect(result.document.tasks[0]).toMatchObject({ status: 'in_progress', activeForm: 'doing a' });
    expect(result.op).toMatchObject({ items: [{ kind: 'created', status: 'in_progress' }] });
  });

  it('refuses to create a task that is already a tombstone', () => {
    const result = upsert(emptyDocument(), [{ subject: 'a', status: 'deleted' }]);

    expect(failureAt(result.op, 0)).toBe('cannot create a task with status deleted; create it, then use action delete');
    expect(result.document.tasks).toHaveLength(0);
  });

  it('refuses delta dependency fields on a new entry', () => {
    const result = upsert(documentWith(['first']), [{ subject: 'a', addBlockedBy: [1] }]);

    expect(failureAt(result.op, 0)).toBe(
      'addBlockedBy / removeBlockedBy are only for an entry with an id; a new task uses blockedBy',
    );
  });
});

describe('applyTaskMutation upsert updates', () => {
  it('lets a blocked task start early', () => {
    const blocked = upsert(documentWith(['first']), [{ subject: 'second', blockedBy: [1] }]);
    const result = upsert(blocked.document, [{ id: 2, status: 'in_progress' }]);

    expect(result.op).toMatchObject({ applied: 1, failed: 0 });
  });
  it('records a status transition as changed', () => {
    const result = upsert(documentWith(['first']), [{ id: 1, status: 'in_progress' }]);

    expect(result.op).toEqual({
      kind: 'upsert',
      applied: 1,
      failed: 0,
      items: [{ index: 0, kind: 'updated', id: 1, fromStatus: 'pending', toStatus: 'in_progress' }],
    });
  });

  it('reports a no-op update as unchanged', () => {
    const result = upsert(documentWith(['first']), [{ id: 1, status: 'pending' }]);

    expect(result.op).toMatchObject({ applied: 1, items: [{ kind: 'unchanged', id: 1, status: 'pending' }] });
  });

  it('rejects an illegal transition out of completed', () => {
    const completed = upsert(documentWith(['first']), [{ id: 1, status: 'completed' }]);

    const result = upsert(completed.document, [{ id: 1, status: 'in_progress' }]);

    expect(failureAt(result.op, 0)).toBe('illegal transition completed -> in_progress');
  });

  it('allows retrying a failed task', () => {
    const failed = upsert(documentWith(['first']), [{ id: 1, status: 'failed' }]);

    const result = upsert(failed.document, [{ id: 1, status: 'in_progress' }]);

    expect(result.op).toMatchObject({ items: [{ kind: 'updated', fromStatus: 'failed', toStatus: 'in_progress' }] });
  });

  it('requires at least one mutable field', () => {
    const result = upsert(documentWith(['first']), [{ id: 1 }]);

    expect(failureAt(result.op, 0)).toContain('nothing to change');
  });

  it('rejects an unknown id rather than creating a task', () => {
    const document = documentWith(['first']);

    const result = upsert(document, [{ id: 99, status: 'completed' }]);

    expect(failureAt(result.op, 0)).toBe('#99 not found');
    expect(result.document.tasks).toHaveLength(1);
  });

  it('refuses the absolute dependency set on an entry with an id', () => {
    const result = upsert(documentWith(['first', 'second']), [{ id: 2, blockedBy: [1] }]);

    expect(failureAt(result.op, 0)).toBe(
      'blockedBy is only for a new entry; use addBlockedBy / removeBlockedBy on an entry that has an id',
    );
  });

  it('merges blockedBy additively and deletes metadata keys set to null', () => {
    const document = documentWith(['first', 'second', 'third']);

    const withMetadata = upsert(document, [{ id: 3, metadata: { a: 1, b: 2 } }]);
    const blocked = upsert(withMetadata.document, [{ id: 3, addBlockedBy: [1, 2] }]);
    const trimmed = upsert(blocked.document, [{ id: 3, removeBlockedBy: [1], metadata: { a: null } }]);

    const task = trimmed.document.tasks.find((candidate) => candidate.id === 3);
    expect(task?.blockedBy).toEqual([2]);
    expect(task?.metadata).toEqual({ b: 2 });
  });

  it('rejects a self-block', () => {
    const result = upsert(documentWith(['first']), [{ id: 1, addBlockedBy: [1] }]);

    expect(failureAt(result.op, 0)).toBe('cannot block #1 on itself');
  });

  it('rejects a dependency cycle', () => {
    const linked = upsert(documentWith(['first', 'second']), [{ id: 1, addBlockedBy: [2] }]);

    const result = upsert(linked.document, [{ id: 2, addBlockedBy: [1] }]);

    expect(failureAt(result.op, 0)).toBe('addBlockedBy would create a cycle in the blockedBy graph');
  });

  it('allows a remove that breaks a cycle before the add that would close it', () => {
    // #1 blocked by #2; re-pointing #1 at #3 and #2 at #1 in turn is legal, but
    // a cycle check run against the pre-edit array would see #1 -> #2 -> #1.
    const seeded = upsert(documentWith(['first', 'second', 'third']), [{ id: 1, addBlockedBy: [2] }]);

    const repointed = upsert(seeded.document, [{ id: 1, removeBlockedBy: [2], addBlockedBy: [3] }]);
    const result = upsert(repointed.document, [{ id: 2, addBlockedBy: [1] }]);

    expect(failureAt(result.op, 0)).toBeUndefined();
    expect(result.document.tasks.find((task) => task.id === 1)?.blockedBy).toEqual([3]);
    expect(result.document.tasks.find((task) => task.id === 2)?.blockedBy).toEqual([1]);
  });
});

describe('applyTaskMutation upsert batching', () => {
  it('rejects the whole call when tasks is missing or empty', () => {
    expect(applyTaskMutation(emptyDocument(), 'upsert', {}, NOW).op).toMatchObject({ kind: 'error' });
    expect(upsert(emptyDocument(), []).op).toMatchObject({ kind: 'error' });
  });

  it('rejects a call over the entry cap without applying any of it', () => {
    const tasks = Array.from({ length: MAX_UPSERT_ITEMS + 1 }, (_, index) => ({ subject: `t${index}` }));

    const result = upsert(emptyDocument(), tasks);

    expect(result.op).toMatchObject({ kind: 'error' });
    expect(result.document.tasks).toHaveLength(0);
  });

  it('rejects new tasks at the configured board limit but still allows updates', () => {
    const document = documentWith(['first', 'second']);

    const result = applyTaskMutation(
      document,
      'upsert',
      { tasks: [{ id: 1, status: 'in_progress' }, { subject: 'third' }] },
      NOW,
      2,
    );

    expect(result.op).toMatchObject({ applied: 1, failed: 1 });
    expect(result.document.tasks[0].status).toBe('in_progress');
    expect(failureAt(result.op, 1)).toContain('delete completed tasks first');
  });

  it('partially applies creations until the configured board limit is reached', () => {
    const result = applyTaskMutation(
      documentWith(['first']),
      'upsert',
      { tasks: [{ subject: 'second' }, { subject: 'third' }] },
      NOW,
      2,
    );

    expect(result.op).toMatchObject({ applied: 1, failed: 1 });
    expect(result.document.tasks.map((task) => task.subject)).toEqual(['first', 'second']);
    expect(failureAt(result.op, 1)).toContain('task limit of 2 reached');
  });

  it('does not count deleted completed tasks against the configured board limit', () => {
    const completed = upsert(documentWith(['first', 'second']), [{ id: 1, status: 'completed' }]);
    const trimmed = applyTaskMutation(completed.document, 'delete', { id: 1 }, NOW);

    const result = applyTaskMutation(trimmed.document, 'upsert', { tasks: [{ subject: 'third' }] }, NOW, 2);

    expect(result.op).toMatchObject({ applied: 1, failed: 0 });
    expect(result.document.tasks.find((task) => task.subject === 'third')).toMatchObject({ status: 'pending' });
  });

  it('commits the entries that pass and reports the ones that fail', () => {
    const result = upsert(emptyDocument(), [{ subject: 'a' }, { id: 99, status: 'completed' }, { subject: 'b' }]);

    expect(result.op).toMatchObject({ applied: 2, failed: 1 });
    expect(result.document.tasks.map((task) => task.subject)).toEqual(['a', 'b']);
    expect(failureAt(result.op, 1)).toBe('#99 not found');
  });

  it('does not burn an id on a failed entry', () => {
    const result = upsert(emptyDocument(), [{ subject: 'a' }, { subject: '  ' }, { subject: 'c' }]);

    expect(result.document.tasks.map((task) => task.id)).toEqual([1, 2]);
    expect(result.document.nextId).toBe(3);
  });

  it('returns the original document untouched when every entry fails', () => {
    const document = documentWith(['first']);

    const result = upsert(document, [{ id: 98 }, { id: 99, status: 'completed' }]);

    expect(result.op).toMatchObject({ applied: 0, failed: 2 });
    expect(result.document).toBe(document);
  });

  it('threads the document so a later entry sees an earlier one', () => {
    const result = upsert(documentWith(['first']), [
      { id: 1, status: 'in_progress' },
      { id: 1, status: 'completed' },
    ]);

    expect(result.op).toMatchObject({
      items: [
        { index: 0, kind: 'updated', fromStatus: 'pending', toStatus: 'in_progress' },
        { index: 1, kind: 'updated', fromStatus: 'in_progress', toStatus: 'completed' },
      ],
    });
  });

  it('lets a later entry update a task created earlier in the same call', () => {
    const result = upsert(emptyDocument(), [{ subject: 'a' }, { id: 1, status: 'in_progress' }]);

    expect(result.op).toMatchObject({ applied: 2, failed: 0 });
    expect(result.document.tasks[0].status).toBe('in_progress');
  });
});

describe('applyTaskMutation upsert refs', () => {
  it('resolves a ref declared by an earlier entry', () => {
    const result = upsert(emptyDocument(), [
      { ref: 'api', subject: 'Design the API' },
      { subject: 'Implement the API', blockedBy: ['api'] },
    ]);

    expect(result.document.tasks[1].blockedBy).toEqual([1]);
    expect(result.op).toMatchObject({
      items: [
        { index: 0, kind: 'created', ref: 'api', id: 1 },
        { index: 1, kind: 'created', id: 2, blockedBy: [1] },
      ],
    });
  });

  it('rejects a forward ref, since refs resolve backward only', () => {
    const result = upsert(emptyDocument(), [
      { subject: 'Implement the API', blockedBy: ['api'] },
      { ref: 'api', subject: 'Design the API' },
    ]);

    expect(failureAt(result.op, 0)).toContain('unknown ref "api"');
    expect(result.op).toMatchObject({ applied: 1, failed: 1 });
  });

  it('cascades a failed ref owner to every entry that depends on it', () => {
    const result = upsert(emptyDocument(), [
      { ref: 'api', subject: '   ' },
      { ref: 'impl', subject: 'Implement', blockedBy: ['api'] },
      { subject: 'Test', blockedBy: ['impl'] },
    ]);

    expect(result.op).toMatchObject({ applied: 0, failed: 3 });
    expect(failureAt(result.op, 1)).toBe('blockedBy: ref "api" refers to item[0], which failed');
    expect(failureAt(result.op, 2)).toBe('blockedBy: ref "impl" refers to item[1], which failed');
  });

  it('rejects a duplicate ref', () => {
    const result = upsert(emptyDocument(), [
      { ref: 'api', subject: 'first' },
      { ref: 'api', subject: 'second' },
    ]);

    expect(failureAt(result.op, 1)).toContain('duplicate ref "api"');
  });

  it('rejects a ref on an entry that also carries an id', () => {
    const result = upsert(documentWith(['first']), [{ id: 1, ref: 'api', status: 'completed' }]);

    expect(failureAt(result.op, 0)).toBe('ref is only valid when creating a task; drop the id, or drop the ref');
  });

  it('rejects a ref that does not start with a letter', () => {
    const result = upsert(emptyDocument(), [{ ref: '3api', subject: 'a' }]);

    expect(failureAt(result.op, 0)).toContain('is invalid');
  });

  it('rejects a numeric-looking dependency string rather than coercing it', () => {
    const result = upsert(documentWith(['first']), [{ subject: 'a', blockedBy: ['3'] }]);

    expect(failureAt(result.op, 0)).toBe('blockedBy: "3" is not a valid ref; pass an existing task id as a number');
  });

  it('resolves a ref in addBlockedBy on a later entry', () => {
    const result = upsert(documentWith(['existing']), [
      { ref: 'fresh', subject: 'new work' },
      { id: 1, addBlockedBy: ['fresh'] },
    ]);

    expect(result.document.tasks.find((task) => task.id === 1)?.blockedBy).toEqual([2]);
  });
});

describe('applyTaskMutation delete and clear', () => {
  it('tombstones rather than removing', () => {
    const result = applyTaskMutation(documentWith(['first']), 'delete', { id: 1 }, NOW);

    expect(result.document.tasks[0].status).toBe('deleted');
    expect(result.op).toEqual({ kind: 'delete', id: 1, subject: 'first' });
  });

  it('refuses to delete a task with a running delegation', () => {
    const document = documentWith(['first']);
    document.tasks[0].delegation = { requestId: 'r1', agent: 'reviewer', state: 'running' };

    const result = applyTaskMutation(document, 'delete', { id: 1 }, NOW);

    expect(result.op).toMatchObject({ kind: 'error' });
    expect((result.op as { message: string }).message).toContain('running delegation');
  });

  it('refuses to clear unfinished tasks unless forced, and never reuses ids', () => {
    const document = documentWith(['first', 'second']);
    const refused = applyTaskMutation(document, 'clear', {}, NOW);

    expect((refused.op as { message: string }).message).toContain('unfinished (#1, #2)');
    expect(refused.document.tasks).toHaveLength(2);

    const result = applyTaskMutation(document, 'clear', { force: true }, NOW);
    expect(result.document.tasks).toEqual([]);
    expect(result.document.nextId).toBe(3);
    expect(result.op).toEqual({ kind: 'clear', count: 2 });
  });

  it('clears finished work without force and counts no tombstones', () => {
    let document = documentWith(['first', 'second']);
    document = applyTaskMutation(document, 'upsert', { tasks: [{ id: 1, status: 'completed' }] }, NOW).document;
    document = applyTaskMutation(document, 'delete', { id: 2 }, NOW).document;

    expect(applyTaskMutation(document, 'clear', {}, NOW).op).toEqual({ kind: 'clear', count: 1 });
  });

  it('refuses to update a deleted task', () => {
    const document = applyTaskMutation(documentWith(['first']), 'delete', { id: 1 }, NOW).document;
    const result = applyTaskMutation(document, 'upsert', { tasks: [{ id: 1, subject: 'again' }] }, NOW);

    expect(JSON.stringify(result.op)).toContain('#1 is deleted; create a new task instead');
  });

  it('refuses an upsert to deleted while a delegation runs', () => {
    const document = documentWith(['first']);
    document.tasks[0].delegation = { requestId: 'r1', agent: 'reviewer', state: 'running' };
    const result = applyTaskMutation(document, 'upsert', { tasks: [{ id: 1, status: 'deleted' }] }, NOW);

    expect(JSON.stringify(result.op)).toContain('#1 has a running delegation');
    expect(result.document.tasks[0].status).toBe('pending');
  });

  it('refuses to clear while a delegation is in flight', () => {
    const document = documentWith(['first']);
    document.tasks[0].delegation = { requestId: 'r1', agent: 'reviewer', state: 'requested' };

    const result = applyTaskMutation(document, 'clear', {}, NOW);

    expect(result.op).toMatchObject({ kind: 'error' });
    expect(result.document.tasks).toHaveLength(1);
  });
});

describe('applyTaskMutation read actions', () => {
  it('does not modify the document on list', () => {
    const document = documentWith(['first']);

    const result = applyTaskMutation(document, 'list', { status: 'pending' }, NOW);

    expect(result.document).toBe(document);
    expect(result.op).toEqual({ kind: 'list', includeDeleted: false, statusFilter: 'pending' });
  });

  it('errors when getting a missing task', () => {
    const result = applyTaskMutation(emptyDocument(), 'get', { id: 4 }, NOW);

    expect(result.op).toEqual({ kind: 'error', code: 'task_not_found', message: '#4 not found' });
  });
});

describe('standing timebox tasks', () => {
  const SYDNEY = 'Australia/Sydney';
  const DAILY = { window: '1d', target: 1 };

  function standingDocument(timeZone?: string): TaskDocument {
    return applyTaskMutation(
      emptyDocument(),
      'upsert',
      { tasks: [{ subject: 'Check inbox', timebox: DAILY }] },
      NOW,
      15,
      timeZone,
    ).document;
  }

  function start(document: TaskDocument): TaskDocument {
    return upsert(document, [{ id: 1, status: 'in_progress' }]).document;
  }

  function complete(document: TaskDocument, now = NOW, timeZone?: string) {
    return applyTaskMutation(document, 'upsert', { tasks: [{ id: 1, status: 'completed' }] }, now, 15, timeZone);
  }

  it('records a run in the current window and returns the task to pending', () => {
    const result = complete(start(standingDocument()));

    expect(result.op).toMatchObject({
      items: [{ kind: 'updated', id: 1, fromStatus: 'in_progress', toStatus: 'pending', timeboxRun: true }],
    });
    expect(result.document.tasks[0]).toMatchObject({
      status: 'pending',
      timebox: { window: '1d', target: 1, anchor: NOW, zone: 'UTC' },
      runs: { total: 1, lastDoneAt: NOW, window: 1, count: 1 },
    });
  });

  it('captures the person zone and restarts the count when the window rolls', () => {
    const created = standingDocument(SYDNEY);
    expect(created.tasks[0]!.timebox?.zone).toBe(SYDNEY);
    let document = complete(start(created), NOW, SYDNEY).document;
    document = complete(start(document), '2026-08-02T05:00:00.000Z', SYDNEY).document;

    expect(document.tasks[0]!.runs).toMatchObject({ total: 2, count: 1 });
    expect(document.tasks[0]!.runs!.window).toBeGreaterThan(1);
  });

  it('falls back to UTC for an unknown zone', () => {
    expect(standingDocument('Not/AZone').tasks[0]!.timebox?.zone).toBe('UTC');
  });

  it('refuses a completion that was not started, so a retry cannot count twice', () => {
    const once = complete(start(standingDocument())).document;
    const retry = complete(once);

    expect(failureAt(retry.op, 0)).toBe(
      '#1 is standing work; mark it in_progress first, then completed, to record a run',
    );
    expect(retry.document).toBe(once);
    expect(retry.document.tasks[0]!.runs?.total).toBe(1);
  });

  it('refuses manual completion while the standing task is delegated', () => {
    const document = start(standingDocument());
    document.tasks[0]!.delegation = { requestId: 'r1', agent: 'reviewer', state: 'running' };

    expect(failureAt(complete(document).op, 0)).toBe(
      '#1 is delegated; its run is recorded when the delegation finishes',
    );
  });

  it('refuses starting completed, adding a target later and clearing a standing timebox', () => {
    const created = upsert(emptyDocument(), [{ subject: 'Check inbox', timebox: DAILY, status: 'completed' }]);
    const oneOff = upsert(emptyDocument(), [{ subject: 'Ship', timebox: '2h' }]).document;

    expect(failureAt(created.op, 0)).toContain('standing work cannot start completed');
    expect(failureAt(upsert(oneOff, [{ id: 1, timebox: { window: '1d', target: 2 } }]).op, 0)).toContain(
      'standing target is set at creation',
    );
    expect(failureAt(upsert(standingDocument(), [{ id: 1, timebox: null }]).op, 0)).toContain('keeps its timebox');
  });

  it('refuses standing work as a blocker', () => {
    const document = upsert(standingDocument(), [{ subject: 'Ship it' }]).document;

    expect(failureAt(upsert(document, [{ subject: 'Wait', blockedBy: [1] }]).op, 0)).toBe(
      'blockedBy: #1 is standing work; it never finishes, so it cannot block tasks',
    );
    expect(failureAt(upsert(document, [{ id: 2, addBlockedBy: [1] }]).op, 0)).toBe(
      'addBlockedBy: #1 is standing work; it never finishes, so it cannot block tasks',
    );
  });

  it('gives standing work its own capacity', () => {
    const withLimit = (document: TaskDocument, tasks: TaskItemMutation[]) =>
      applyTaskMutation(document, 'upsert', { tasks }, NOW, 1);
    const ordinary = withLimit(emptyDocument(), [{ subject: 'One-off' }]).document;
    const both = withLimit(ordinary, [{ subject: 'Check inbox', timebox: DAILY }]);

    expect(both.op).toMatchObject({ applied: 1, failed: 0 });
    expect(failureAt(withLimit(both.document, [{ subject: 'Prospect', timebox: DAILY }]).op, 0)).toBe(
      'standing task limit of 1 reached; delete a standing task before adding another',
    );
    expect(failureAt(withLimit(both.document, [{ subject: 'Another one-off' }]).op, 0)).toContain('task limit of 1');
  });

  it('keeps standing work, its history and the id counter on clear', () => {
    let document = upsert(emptyDocument(), [
      { subject: 'Ship it', ref: 'ship' },
      { subject: 'Check inbox', timebox: DAILY },
      { subject: 'Write notes' },
    ]).document;
    document = upsert(document, [{ id: 2, status: 'in_progress' }]).document;
    document = upsert(document, [{ id: 2, status: 'completed' }]).document;

    expect(applyTaskMutation(document, 'clear', {}, NOW).op).toMatchObject({ kind: 'error' });
    const result = applyTaskMutation(document, 'clear', { force: true }, NOW);

    expect(result.op).toEqual({ kind: 'clear', count: 2, kept: 1 });
    expect(result.document.nextId).toBe(4);
    expect(result.document.tasks).toEqual([
      expect.objectContaining({ id: 2, status: 'pending', runs: expect.objectContaining({ total: 1 }) }),
    ]);
  });

  it('keeps the anchor when only the target changes, and re-anchors on a new window', () => {
    const document = complete(start(standingDocument())).document;
    const later = '2026-07-31T13:00:00.000Z';
    const target = applyTaskMutation(
      document,
      'upsert',
      { tasks: [{ id: 1, timebox: { window: '1d', target: 3 } }] },
      later,
    );
    expect(target.op).toMatchObject({ items: [{ kind: 'updated' }] });
    expect(target.document.tasks[0]!.timebox).toMatchObject({ target: 3, anchor: NOW });

    const moved = applyTaskMutation(document, 'upsert', { tasks: [{ id: 1, timebox: '17:00' }] }, later);
    expect(moved.document.tasks[0]!.timebox).toMatchObject({ window: '17:00', target: 1, anchor: later });
    expect(moved.document.tasks[0]!.runs).toMatchObject({ total: 1, window: 0, count: 0 });
  });

  it('records the run start, keeps it through edits, and clears it when the run ends', () => {
    const later = '2026-07-31T13:00:00.000Z';
    const running = start(standingDocument());
    expect(running.tasks[0]!.startedAt).toBe(NOW);
    const edited = applyTaskMutation(running, 'upsert', { tasks: [{ id: 1, description: 'more' }] }, later).document;
    expect(edited.tasks[0]!.startedAt).toBe(NOW);
    expect(complete(edited).document.tasks[0]!.startedAt).toBeUndefined();
  });
});

describe('applyTaskMutation one-off timeboxes', () => {
  it('sets, normalizes, changes and clears a timebox', () => {
    let document = upsert(emptyDocument(), [{ subject: 'Ship', timebox: '2026-08-01T17:00:00+10:00' }]).document;
    expect(document.tasks[0]!.timebox).toEqual({ window: '2026-08-01T07:00:00.000Z', anchor: NOW, zone: 'UTC' });

    // The same instant spelled differently is no change.
    expect(upsert(document, [{ id: 1, timebox: '2026-08-01T07:00:00Z' }]).op).toMatchObject({
      items: [{ kind: 'unchanged' }],
    });

    const moved = upsert(document, [{ id: 1, timebox: { window: '2026-08-02', shift: '1d' } }]);
    expect(moved.op).toMatchObject({ items: [{ kind: 'updated' }] });
    document = moved.document;
    expect(document.tasks[0]!.timebox).toMatchObject({ window: '2026-08-02', shift: '1d' });

    document = upsert(document, [{ id: 1, timebox: null }]).document;
    expect(document.tasks[0]!.timebox).toBeUndefined();
  });

  it('refuses bad values', () => {
    const document = upsert(emptyDocument(), [{ subject: 'Ship' }]).document;
    expect(failureAt(upsert(document, [{ id: 1, timebox: '5m' }]).op, 0)).toMatch(/15m to 12w/);
    expect(failureAt(upsert(document, [{ subject: 'x', timebox: '2026-08-01T17:00' }]).op, 0)).toMatch(/offset/);
    expect(failureAt(upsert(document, [{ subject: 'x', timebox: '2020-01-01' }]).op, 0)).toMatch(/already ended/);
  });
});

describe('applyTaskMutation reconcile and run verification evidence', () => {
  it('commits reconcile atomically and rolls back the whole batch on partial failure or stale reviewToken', () => {
    const profileKey = 'work:hash-1';
    const initial = emptyDocument();
    const token = standingReviewToken(initial.tasks, profileKey);

    // Partial item failure must roll back both items and routineCoverage.
    const failed = applyTaskMutation(
      initial,
      'upsert',
      {
        tasks: [
          { subject: 'Daily check', timebox: { window: '1d', target: 1 } },
          { id: 99, status: 'completed' },
        ],
        reconcile: { reviewToken: token, sufficient: true },
      },
      NOW,
      15,
      'UTC',
      profileKey,
    );
    expect(failed.op.kind).toBe('error');
    expect(failed.document.rev).toBe(initial.rev);
    expect(failed.document.tasks).toEqual([]);
    expect(failed.document.routineCoverage).toBeUndefined();

    // Valid reconcile stamps routineCoverage.
    const stamped = applyTaskMutation(
      initial,
      'upsert',
      {
        tasks: [{ subject: 'Daily check', timebox: { window: '1d', target: 1 } }],
        reconcile: { reviewToken: token, sufficient: true },
      },
      NOW,
      15,
      'UTC',
      profileKey,
    );
    expect(stamped.op.kind).toBe('upsert');
    expect(stamped.document.routineCoverage).toMatchObject({
      profileKey,
      sufficient: true,
    });

    // Stale reviewToken (changed standing definitions) is rejected without mutating.
    const stale = applyTaskMutation(
      { ...stamped.document, rev: stamped.document.rev + 1 },
      'upsert',
      { tasks: [], reconcile: { reviewToken: token, sufficient: true } },
      NOW,
      15,
      'UTC',
      profileKey,
    );
    expect(stale.op).toMatchObject({ kind: 'error', message: expect.stringMatching(/reviewToken/i) });
  });

  it('records reportedRef and note on standing completion and clears them on the next completion without them', () => {
    let document = upsert(emptyDocument(), [{ subject: 'Daily check', timebox: { window: '1d', target: 2 } }]).document;
    document = upsert(document, [{ id: 1, status: 'in_progress' }]).document;
    document = upsert(document, [
      { id: 1, status: 'completed', note: 'Checked 5 messages', reportedRef: 'msg-123' },
    ]).document;
    expect(document.tasks[0]?.runs).toMatchObject({
      total: 1,
      count: 1,
      lastStartedAt: NOW,
      lastDoneAt: NOW,
      lastNote: 'Checked 5 messages',
      lastReportedRef: 'msg-123',
    });

    // Next completion without note/reportedRef clears previous run's note/reportedRef.
    document = upsert(document, [{ id: 1, status: 'in_progress' }]).document;
    document = upsert(document, [{ id: 1, status: 'completed' }]).document;
    expect(document.tasks[0]?.runs?.total).toBe(2);
    expect(document.tasks[0]?.runs?.lastNote).toBeUndefined();
    expect(document.tasks[0]?.runs?.lastReportedRef).toBeUndefined();
  });
});
