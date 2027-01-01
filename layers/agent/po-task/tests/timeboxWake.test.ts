import { describe, expect, it } from 'vitest';

import { emptyDocument, standingReviewToken, type TaskDocument, type TaskItemMutation } from '../src/models/task';
import { applyTaskMutation } from '../src/services/reducer';
import { newObligation } from '../src/services/taskObligation';
import { createTimeboxWakeProvider, overdueReviews } from '../src/services/timeboxWake';

const NOW = '2026-11-24T01:00:00.000Z';
const upsert = (document: TaskDocument, tasks: TaskItemMutation[]) =>
  applyTaskMutation(document, 'upsert', { tasks }, NOW, 15, 'Australia/Sydney').document;

describe('timebox wake provider', () => {
  it('wakes standing work while under target, once per window', async () => {
    let document = upsert(emptyDocument(), [
      { subject: 'Check inbox', timebox: { window: '1d', target: 2 } },
      { subject: 'Prospect', timebox: { window: '1d', target: 1 } },
      { subject: 'Old routine', timebox: { window: '1d', target: 1 } },
    ]);
    document = upsert(document, [{ id: 3, status: 'deleted' }]);
    for (const id of [1, 2]) {
      document = upsert(document, [{ id, status: 'in_progress' }]);
      document = upsert(document, [{ id, status: 'completed' }]);
    }
    const provider = createTimeboxWakeProvider({ tasks: () => document.tasks });

    expect(provider.guidance).toContain(
      'For a due standing task, mark it in_progress, do the work, then mark it completed.',
    );
    expect(await provider.records(Date.parse(NOW), 0)).toEqual([
      {
        taskId: 1,
        source: '@agimon-ai/po-task',
        title: 'Check inbox',
        covers: false,
        due: true,
        progress: '1 1',
        deliveryKey: expect.any(String),
        dueSince: Date.parse('2026-11-23T13:00:00.000Z'),
        dueAt: Date.parse('2026-11-24T13:00:00.000Z'),
        line: '- #1 Check inbox (1/2 this window)',
        prompt: expect.stringContaining('Run standing task #1 within 30m'),
      },
      expect.objectContaining({ title: 'Prospect', due: false, line: '- #2 Prospect (1/1 this window)' }),
    ]);
    // Sydney midnight starts window 2 at zero runs, so both are due again and their progress changes.
    const tomorrow = await provider.records(Date.parse('2026-11-24T14:00:00.000Z'), 0);
    expect(tomorrow.map((entry) => [entry.due, entry.progress])).toEqual([
      [true, '2 0'],
      [true, '2 0'],
    ]);
  });

  it('keeps waking a failed standing task and says its last run failed', async () => {
    let document = upsert(emptyDocument(), [{ subject: 'Prospect', timebox: { window: '1d', target: 1 } }]);
    document = upsert(document, [{ id: 1, status: 'in_progress' }]);
    document = upsert(document, [{ id: 1, status: 'failed' }]);
    const provider = createTimeboxWakeProvider({ tasks: () => document.tasks });

    expect(await provider.records(Date.parse(NOW), 0)).toEqual([
      expect.objectContaining({ due: true, line: '- #1 Prospect (0/1 this window) (last run failed)' }),
    ]);
  });
  it('arms a wrap-up time for a standing run, then is due once for that run', async () => {
    let document = upsert(emptyDocument(), [{ subject: 'Prospect', timebox: { window: '1d', target: 1 } }]);
    document = upsert(document, [{ id: 1, status: 'in_progress' }]);
    const provider = createTimeboxWakeProvider({ tasks: () => document.tasks });
    const wrapAt = Date.parse(NOW) + 30 * 60 * 1000;

    expect(await provider.records(Date.parse(NOW), 0)).toEqual([
      expect.objectContaining({ dueAt: wrapAt, line: '- #1 Prospect (in_progress, wrap up by 12:30)' }),
    ]);
    const [late] = await provider.records(wrapAt, 0);
    expect(late).toMatchObject({ due: true, progress: `1 0 wrapup ${NOW}` });
    expect(late?.prompt).toContain('Wrap up standing task #1 now');
    // An edit during the run keeps its start, so the wake key does not change.
    document = applyTaskMutation(
      document,
      'upsert',
      { tasks: [{ id: 1, description: 'more' }] },
      '2026-11-24T01:10:00.000Z',
    ).document;
    expect((await provider.records(wrapAt, 0))[0]?.progress).toBe(`1 0 wrapup ${NOW}`);
  });
  it('wakes a one-off timebox only once soon or overrun, one bucket and window at a time', async () => {
    const document = upsert(emptyDocument(), [
      { subject: 'Ship release', timebox: '2026-11-24T14:00:00+11:00' },
      { subject: 'Plan quarter', timebox: '2026-11-30' },
      { subject: 'No timebox' },
    ]);
    const provider = createTimeboxWakeProvider({ tasks: () => document.tasks });
    const at = async (iso: string) =>
      (await provider.records(Date.parse(iso), 0)).map((entry) => [entry.title, entry.due, entry.progress]);

    expect(await at(NOW)).toEqual([
      ['Ship release', false, '1 today'],
      ['Plan quarter', false, '1 later'],
      ['No timebox', undefined, undefined],
    ]);
    expect((await at('2026-11-24T02:45:00.000Z'))[0]).toEqual(['Ship release', true, '1 soon']);
    expect((await at('2026-11-24T04:00:00.000Z'))[0]).toEqual(['Ship release', true, '2 overrun']);
    expect((await at('2026-11-24T06:00:00.000Z'))[0]).toEqual(['Ship release', true, '3 overrun']);
    expect((await provider.records(Date.parse('2026-11-24T02:45:00.000Z'), 0))[0]?.prompt).toContain(
      'Review task #1 (Ship release)',
    );
  });

  it('turns undelegated in_progress work due just after two hours, once per touch', async () => {
    let document = upsert(emptyDocument(), [{ subject: 'Draft' }]);
    document = upsert(document, [{ id: 1, status: 'in_progress' }]);
    const provider = createTimeboxWakeProvider({ tasks: () => document.tasks });
    const dueAt = Date.parse(NOW) + 2 * 3_600_000 + 1;

    expect(await provider.records(dueAt - 1, 0)).toEqual([
      {
        taskId: 1,
        source: '@agimon-ai/po-task',
        title: 'Draft',
        covers: false,
        dueAt,
        line: '- #1 Draft (in_progress)',
      },
    ]);
    expect(await provider.records(dueAt, 0)).toEqual([
      expect.objectContaining({ due: true, progress: `1:${NOW}`, prompt: expect.stringContaining('stale task #1') }),
    ]);
  });

  it('arms exact-key owner review before blockedBy and never emits a second stale or delegate wake', async () => {
    const { tasks } = upsert(emptyDocument(), [
      { subject: 'Gate' },
      { subject: 'Inspect', blockedBy: [1] },
      { subject: 'Publish', blockedBy: [2] },
    ]);
    const task = tasks[1]!;
    const at = Date.parse(NOW);
    const row = newObligation(
      { kind: 'subagent', taskId: 2, dispatchKey: 'request', expectedOutcome: 'Inspect', followUpAt: NOW },
      NOW,
    );
    task.delegation = { requestId: 'request', agent: 'worker', state: 'running', startedAt: NOW };
    task.outcomeObligations = [row];
    const read = (time: number) => createTimeboxWakeProvider({ tasks: () => tasks }).records(time, 0);
    expect((await read(at - 1)).find((r) => r.taskId === 2)).toMatchObject({ dueAt: at, due: false });
    expect(overdueReviews(tasks, at - 1)).toEqual([]);
    expect(overdueReviews(tasks, at)).toEqual([{ kind: 'overdue', entityId: 'request', revision: NOW }]);
    const key = JSON.stringify(['request', NOW]);
    for (const now of [at, at + 86400000]) {
      const records = await read(now);
      expect(records.filter((r) => r.due)).toMatchObject([
        { taskId: 2, deliveryKey: key, prompt: expect.stringContaining('tasks.verify') },
      ]);
      expect(records.find((r) => r.taskId === 3)?.obstacle).toBe('untracked');
    }
    row.followUpAt = new Date(at + 60000).toISOString();
    expect((await read(at + 60000)).find((r) => r.due)?.deliveryKey).not.toBe(key);
    row.state = 'verified';
    expect(overdueReviews(tasks, at + 86400000)).toEqual([]);
    expect((await read(at + 86400000)).some((r) => r.due)).toBe(false);
    delete task.outcomeObligations;
    expect((await read(at + 86400000)).find((r) => r.due)?.taskId).toBe(2);
  });

  it('shows an active delegation as waiting only, even with a due timebox', async () => {
    let document = upsert(emptyDocument(), [
      { subject: 'Untimed' },
      { subject: 'Boxed', timebox: '2026-11-24T14:00:00+11:00' },
    ]);
    for (const task of document.tasks) {
      task.status = 'in_progress';
      task.delegation = { requestId: 'r', agent: 'a', state: 'running' };
    }
    const provider = createTimeboxWakeProvider({ tasks: () => document.tasks });
    const records = await provider.records(Date.parse('2026-11-24T04:00:00.000Z'), 0);
    expect(records.map((entry) => [entry.line, entry.due, entry.covers, entry.dueAt])).toEqual([
      ['- #2 Boxed (waiting on delegate)', undefined, false, undefined],
      ['- #1 Untimed (waiting on delegate)', undefined, false, undefined],
    ]);
    // A finished delegation hands the task back: it can go stale again.
    document.tasks[0]!.delegation!.state = 'failed';
    expect((await provider.records(Date.parse('2026-11-24T04:00:00.000Z'), 0))[1]).toMatchObject({ due: true });
  });

  it('keeps all untimed transitions, stale first, and never arms a task without updatedAt', async () => {
    const document = upsert(
      emptyDocument(),
      Array.from({ length: 10 }, (_, index) => ({ subject: `T${index + 1}` })),
    );
    document.tasks[9]!.status = 'in_progress';
    document.tasks[0]!.status = 'in_progress';
    delete document.tasks[0]!.updatedAt;
    const provider = createTimeboxWakeProvider({ tasks: () => document.tasks });
    const before = await provider.records(Date.parse(NOW), 0);
    expect(before[9]?.dueAt).toBe(Date.parse(NOW) + 2 * 3_600_000 + 1);
    expect(before[0]?.dueAt).toBeUndefined();
    const records = await provider.records(Date.parse(NOW) + 3 * 3_600_000, 0);
    expect(records).toHaveLength(10);
    expect(records[0]).toMatchObject({ title: 'T10', due: true });
    expect(records.slice(1).map((entry) => entry.title)).toEqual([
      'T1',
      'T2',
      'T3',
      'T4',
      'T5',
      'T6',
      'T7',
      'T8',
      'T9',
    ]);
    expect(records.some((entry) => entry.dueAt !== undefined)).toBe(false);
  });

  it('finds only the final timed task due on a 201-task board', async () => {
    let document = emptyDocument();
    for (const count of [100, 100, 1]) {
      const tasks = Array.from({ length: count }, () => ({
        subject: 'Same title',
        timebox: count === 1 ? '2026-11-24T12:10:00+11:00' : '2026-11-24T17:00:00+11:00',
      }));
      document = applyTaskMutation(document, 'upsert', { tasks }, NOW, 201, 'Australia/Sydney').document;
    }
    const records = await createTimeboxWakeProvider({ tasks: () => document.tasks }).records(
      Date.parse(NOW) + 9 * 60_000,
      0,
    );
    expect(records).toHaveLength(201);
    expect(records.filter((entry) => entry.due)).toEqual([
      expect.objectContaining({ prompt: expect.stringContaining('#201') }),
    ]);
  });

  it('links only explicitly identified objectives and never steers through a failed prerequisite', async () => {
    const document = upsert(emptyDocument(), [
      { subject: 'Blocker' },
      { subject: 'Routine', timebox: { window: '1d', target: 1 }, metadata: { objectiveId: 'inbox' } },
      { subject: 'Routine', timebox: { window: '1d', target: 1 } },
    ]);
    document.tasks[0]!.status = 'failed';
    document.tasks[1]!.blockedBy = [1];
    const provider = createTimeboxWakeProvider({ tasks: () => document.tasks });
    const blocked = await provider.records(Date.parse(NOW), 0);
    expect(blocked.filter((entry) => entry.due)).toHaveLength(1);
    expect(blocked.find((entry) => entry.waitingObjectiveWindow)?.waitingObjectiveWindow?.id).toBe('inbox');
    document.tasks[0]!.status = 'completed';
    const [first, second] = await provider.records(Date.parse(NOW), 0);
    expect(first?.linkedObjectiveWindow).toEqual({
      id: 'inbox',
      start: Date.parse('2026-11-23T13:00:00Z'),
      end: Date.parse('2026-11-24T13:00:00Z'),
    });
    expect(second?.linkedObjectiveWindow).toBeUndefined();
    expect(first?.deliveryKey).not.toBe(second?.deliveryKey);
  });

  it('reports readState setup gaps and fallbackCovered only when routineCoverage matches profileKey and signature', async () => {
    const profileKey = 'work:hash-v1';
    let document = upsert(emptyDocument(), [{ subject: 'One-off task' }]);
    const provider = createTimeboxWakeProvider({
      tasks: () => document.tasks,
      document: () => document,
      profileKey: () => profileKey,
    });

    // 0 standing tasks with an open one-off still triggers setup, never fallbackCovered.
    const noStanding = await provider.readState!(Date.parse(NOW), 3_600_000);
    expect(noStanding.fallbackCovered).toBe(false);
    expect(noStanding.setup).toBeDefined();
    expect(noStanding.setup?.lines.join('\n')).toContain('reconcile');

    // Add a standing task + reconcile sufficient: true -> fallbackCovered becomes true.
    const added = applyTaskMutation(
      document,
      'upsert',
      {
        tasks: [{ subject: 'Daily inbox', timebox: { window: '1d', target: 1 } }],
        reconcile: { reviewToken: standingReviewToken(document.tasks, profileKey), sufficient: true },
      },
      NOW,
      15,
      'Australia/Sydney',
      profileKey,
    );
    document = added.document;
    const covered = await provider.readState!(Date.parse(NOW), 3_600_000);
    expect(covered.fallbackCovered).toBe(true);
    expect(covered.setup).toBeUndefined();

    // Description edit invalidates standingSignature -> fallbackCovered drops to false and setup reappears.
    document = upsert(document, [{ id: 2, description: 'Updated routine instructions' }]);
    const stale = await provider.readState!(Date.parse(NOW), 3_600_000);
    expect(stale.fallbackCovered).toBe(false);
    expect(stale.setup).toBeDefined();

    // Explicit sufficient: false keeps fallbackCovered false and emits setup.
    document = applyTaskMutation(
      document,
      'upsert',
      {
        tasks: [],
        reconcile: { reviewToken: standingReviewToken(document.tasks, profileKey), sufficient: false },
      },
      NOW,
      15,
      'Australia/Sydney',
      profileKey,
    ).document;
    const explicitInsufficient = await provider.readState!(Date.parse(NOW), 3_600_000);
    expect(explicitInsufficient.fallbackCovered).toBe(false);
    expect(explicitInsufficient.setup).toBeDefined();
  });

  it('arms dueAt at window.end for soon one-off timeboxes so overrun fires next', async () => {
    const document = upsert(emptyDocument(), [{ subject: 'Ship release', timebox: '2026-11-24T14:00:00+11:00' }]);
    const provider = createTimeboxWakeProvider({ tasks: () => document.tasks });
    const [soon] = await provider.records(Date.parse('2026-11-24T02:45:00.000Z'), 0);
    expect(soon).toMatchObject({
      title: 'Ship release',
      due: true,
      dueAt: Date.parse('2026-11-24T14:00:00+11:00'),
      progress: '1 soon',
    });
  });
});
