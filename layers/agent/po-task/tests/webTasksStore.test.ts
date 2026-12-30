import { bindSessionApiWorkspace, t } from '@agimon-ai/po-core/web';
import { describe, expect, it, vi, afterEach } from 'vitest';

import { TASK_ACK_TIMEOUT_MS } from '../src/constants/task';
import taskActivityGroup from '../src/extensions/workspaces/sessions/(frontend)/activity-group/tasks.web';
import {
  canEditTask,
  canMessageTaskAgent,
  canRemoveTask,
  canRetryTask,
  formatDurationMs,
  formatTaskTimestamp,
  groupTasks,
  parseTasksPayload,
  requestActivityPage,
  reduceTasksPayload,
  startTaskRead,
  failTaskRead,
  markTaskPending,
  runsThisWindow,
  taskAckState,
  timeboxLabel,
  taskAgentName,
  taskFollowUpDraft,
  taskStatusChoices,
} from '../src/extensions/workspaces/sessions/(frontend)/channel/_lib/tasksModel';
import {
  createTaskQueries,
  subscribeTaskReads,
  reconnectTaskReads,
  requestTaskRefresh,
  requestTaskEdit,
  requestTaskMessage,
  requestTaskRemoval,
  requestTaskRetry,
  resendTaskRequest,
  taskEditDraft,
  taskEditInstruction,
  taskMessageInstruction,
  tasks,
  tasksChannel,
} from '../src/extensions/workspaces/sessions/(frontend)/channel/_lib/tasksStore';
import {
  tasks as nativeTasks,
  tasksChannel as nativeChannel,
} from '../src/extensions/workspaces/sessions/(frontend)/channel/_lib/tasksStore.native';
import type { WebTask } from '../src/types/webTasks';

describe('task cockpit store', () => {
  it('drafts only from a valid failed task ID, never from private run content', () => {
    const task = {
      id: 7,
      status: 'failed' as const,
      subject: 'private subject',
      delegation: { agent: 'agent', result: { error: 'private failure', output: 'withheld' } },
    };
    expect(taskFollowUpDraft(task, t)).toBe('What happened with task #7, and what should we check next?');
    expect(taskFollowUpDraft({ ...task, id: NaN }, t)).toBeNull();
    expect(taskFollowUpDraft({ ...task, status: 'completed' }, t)).toBeNull();
  });

  it('keeps a named run distinct from its agent type and leaves legacy assignments unchanged', () => {
    const parsed = parseTasksPayload({
      rev: 1,
      tasks: [
        {
          id: 1,
          subject: 'Named',
          status: 'in_progress',
          delegation: { agent: 'package-dev', identity: 'nadia-package-dev-1' },
        },
        { id: 2, subject: 'Legacy', status: 'in_progress', delegation: { agent: 'package-dev' } },
        {
          id: 3,
          subject: 'Invalid identity',
          status: 'in_progress',
          delegation: { agent: 'package-dev', identity: 42 },
        },
      ],
    })!;
    expect(parsed.tasks.map((task) => taskAgentName(task.delegation))).toEqual(['Nadia', 'package-dev', 'package-dev']);
    expect(parsed.tasks.every((task) => task.delegation?.agent === 'package-dev')).toBe(true);
    expect(parsed.tasks[2]!.delegation).not.toHaveProperty('identity');
  });
  it('rejects invalid task keys and does not resolve a malformed run by identity', () => {
    const row = {
      id: 1,
      subject: 'Check',
      status: 'pending',
      blockedBy: [0, -1, 2.5, 3],
      delegation: { runId: 'a/b', identity: 'worker' },
    };
    expect(parseTasksPayload({ rev: 1, generation: ' ', tasks: [row] })).toBeNull();
    const frame = parseTasksPayload({ rev: 1, tasks: [row, ...[0, -1, 2.5, Infinity].map((id) => ({ ...row, id }))] });
    expect(frame?.tasks).toEqual([{ id: 1, subject: 'Check', status: 'pending', blockedBy: [3], delegation: {} }]);
  });
  it('parses task payloads and rejects invalid envelopes', () => {
    tasks.reset();
    expect(tasksChannel.parse({ tasks: [], rev: 'bad' })).toBeNull();
    const payload = tasksChannel.parse({
      rev: 2,
      tasks: [
        { id: 1, subject: 'Pending', status: 'pending', blockedBy: [2, 'bad'] },
        { id: 2, subject: 'Failed', status: 'failed' },
        { id: 'bad', subject: 'Ignored', status: 'pending' },
      ],
    });
    expect(payload).not.toBeNull();
    tasksChannel.apply('s1', payload!);
    expect(tasks.select(tasks.store.state, 's1')).toEqual({
      readState: 'ready',
      rev: 2,
      tasks: [
        { id: 1, subject: 'Pending', status: 'pending', blockedBy: [2] },
        { id: 2, subject: 'Failed', status: 'failed', blockedBy: [] },
      ],
    });
    tasks.reset();
  });

  it('keeps the unavailable flag and ignores an older rev of the same graph', () => {
    tasks.reset();
    const unavailable = tasksChannel.parse({ tasks: [], rev: 0, error: 'unavailable' })!;
    expect(unavailable).toEqual({ tasks: [], rev: 0, error: 'unavailable' });
    expect(tasksChannel.parse({ tasks: [], rev: 0, error: 'other' })).toEqual({ tasks: [], rev: 0 });
    tasksChannel.apply('s1', unavailable);
    expect(tasks.select(tasks.store.state, 's1').error).toBe('unavailable');
    const task = { id: 1, subject: 'New', status: 'pending', blockedBy: [] };
    tasksChannel.apply('s1', tasksChannel.parse({ tasks: [task], rev: 5 })!);
    tasksChannel.apply('s1', tasksChannel.parse({ tasks: [], rev: 4 })!);
    expect(tasks.select(tasks.store.state, 's1')).toEqual({ readState: 'ready', tasks: [task], rev: 5 });
    // A reset store starts at rev 0 again and must not stick on the stale graph.
    tasksChannel.apply('s1', tasksChannel.parse({ tasks: [], rev: 0 })!);
    expect(tasks.select(tasks.store.state, 's1')).toEqual({ readState: 'empty', tasks: [], rev: 0 });
    tasks.reset();
  });

  it('names only the changed fields in an edit prompt', () => {
    const task: WebTask = { id: 4, subject: 'Ship it', description: 'old plan', status: 'pending', blockedBy: [] };
    expect(taskEditInstruction(task, taskEditDraft(task))).toBeNull();

    const instruction = taskEditInstruction(task, { subject: 'Ship it', description: 'old plan', status: 'failed' });
    expect(instruction).toContain('Update task #4');
    expect(instruction).toContain('set status to failed');
    expect(instruction).not.toContain('subject');

    const cleared = taskEditInstruction(task, { subject: 'Ship it later', description: '  ', status: 'pending' });
    expect(cleared).toContain('set subject to "Ship it later"');
    expect(cleared).toContain('clear the description');
  });

  it('sends edits, agent messages, and dependency-safe removal as prompt frames', () => {
    const task: WebTask = { id: 4, subject: 'Ship it', status: 'pending', blockedBy: [] };
    const frames: Array<{ sessionId: string; frame: Record<string, unknown> }> = [];
    const send = (sessionId: string, frame: Record<string, unknown>): void => {
      frames.push({ sessionId, frame });
    };

    expect(requestTaskEdit(send, 's1', task, taskEditDraft(task))).toBe(false);
    expect(requestTaskEdit(send, 's1', task, { subject: 'Ship it', description: '', status: 'in_progress' })).toBe(
      true,
    );
    requestTaskMessage(send, 's1', 4, 'po-developer', ' use the API ');
    requestTaskRemoval(send, 's1', 4);

    expect(frames).toHaveLength(3);
    expect(frames[0]?.frame.message).toContain('set status to in_progress');
    expect(frames[1]?.frame.message).toBe(taskMessageInstruction(4, 'po-developer', 'use the API'));
    expect(frames[1]?.frame.message).toContain('po-developer');
    expect(frames[2]?.frame.message).toContain('repair every dependency');
  });

  it('tracks edit, removal and retry until a newer rev shows the task changed; messages stay untracked', () => {
    tasks.reset();
    const send = (): void => undefined;
    const failed: WebTask = {
      id: 4,
      subject: 'Ship it',
      status: 'failed',
      blockedBy: [],
      delegation: { agent: 'po-developer' },
    };
    const other: WebTask = { id: 5, subject: 'Docs', status: 'pending', blockedBy: [] };
    const removable: WebTask = { id: 6, subject: 'Old', status: 'pending', blockedBy: [] };
    tasksChannel.apply('s1', { tasks: [failed, other, removable], rev: 3 });

    requestTaskRetry(send, 's1', failed);
    requestTaskEdit(send, 's1', other, { subject: 'Docs v2', description: '', status: 'pending' });
    requestTaskRemoval(send, 's1', 6);
    requestTaskMessage(send, 's1', 4, 'po-developer', 'hi');
    const pending = tasks.select(tasks.store.state, 's1').pending!;
    expect(Object.keys(pending)).toEqual(['4', '5', '6']);
    expect(pending[4]).toMatchObject({ action: 'retry', sentRev: 3 });
    expect(pending[4]!.message).toContain('assign it again to po-developer');

    // A newer rev that leaves every task untouched settles nothing.
    tasksChannel.apply('s1', { tasks: [failed, other, removable], rev: 4 });
    expect(Object.keys(tasks.select(tasks.store.state, 's1').pending!)).toEqual(['4', '5', '6']);

    tasksChannel.apply('s1', { tasks: [{ ...failed, status: 'pending' }, other, removable], rev: 5 });
    expect(Object.keys(tasks.select(tasks.store.state, 's1').pending!)).toEqual(['5', '6']);
    tasksChannel.apply('s1', {
      tasks: [
        { ...failed, status: 'pending' },
        { ...other, subject: 'Docs v2' },
      ],
      rev: 6,
    });
    expect(tasks.select(tasks.store.state, 's1').pending).toBeUndefined();
    tasks.reset();
  });

  it('says not applied yet after the timeout and resends the same prompt', () => {
    tasks.reset();
    const frames: string[] = [];
    const send = (_sessionId: string, frame: Record<string, unknown>): void => {
      frames.push(String(frame.message));
    };
    const task: WebTask = { id: 7, subject: 'Flaky', status: 'failed', blockedBy: [] };
    tasksChannel.apply('s1', { tasks: [task], rev: 2 });
    requestTaskRetry(send, 's1', task);
    const ack = tasks.select(tasks.store.state, 's1').pending![7]!;
    expect(taskAckState(ack, ack.sentAt + TASK_ACK_TIMEOUT_MS - 1)).toBe('sending');
    expect(taskAckState(ack, ack.sentAt + TASK_ACK_TIMEOUT_MS)).toBe('notApplied');
    resendTaskRequest(send, 's1', 7, ack);
    expect(frames).toEqual([ack.message, ack.message]);
    expect(frames[0]).toContain('work on it again');
    tasks.reset();
  });

  it('offers Retry only on failed tasks', () => {
    expect(
      (['pending', 'in_progress', 'completed', 'failed'] as const).filter((status) => canRetryTask({ status })),
    ).toEqual(['failed']);
  });

  it('marks the activity group active only while a delegated run is out', () => {
    tasks.reset();
    const publish = (list: WebTask[]): void => {
      tasksChannel.apply('s1', { rev: 1, tasks: list });
    };
    const isActive = (): boolean => taskActivityGroup.activeSource!.isActive('s1');

    publish([{ id: 1, subject: 'Waiting on the agent', status: 'in_progress', blockedBy: [] }]);
    expect(isActive()).toBe(false);

    publish([
      {
        id: 1,
        subject: 'Delegated',
        status: 'in_progress',
        blockedBy: [],
        delegation: { agent: 'po-developer', state: 'running' },
      },
    ]);
    expect(isActive()).toBe(true);

    publish([
      {
        id: 1,
        subject: 'Delegated',
        status: 'completed',
        blockedBy: [],
        delegation: { agent: 'po-developer', state: 'completed' },
      },
    ]);
    expect(isActive()).toBe(false);
    tasks.reset();
  });
});

describe('standing tasks in the cockpit', () => {
  const standing = (id: number, window: number, count: number): WebTask => ({
    id,
    subject: `Routine ${id}`,
    status: 'pending',
    blockedBy: [],
    timebox: { window: '1d', target: 3, anchor: '2026-11-23T13:00:00.000Z', zone: 'Australia/Sydney' },
    runs: { total: 9, lastDoneAt: '2026-11-24T01:00:00.000Z', window, count },
  });

  it('parses the run summary, drops a malformed one, and reads an old payload as ordinary tasks', () => {
    const parsed = parseTasksPayload({
      rev: 1,
      tasks: [
        { ...standing(1, 1, 2) },
        { ...standing(2, 1, 2), runs: { total: '9' } },
        { id: 3, subject: 'Old client payload', status: 'pending', routine: true, deadline: '17:00' },
      ],
    })!;

    expect(parsed.tasks[0]).toEqual(standing(1, 1, 2));
    expect(parsed.tasks[1]).not.toHaveProperty('runs');
    expect(parsed.tasks[2]).toEqual({ id: 3, subject: 'Old client payload', status: 'pending', blockedBy: [] });
  });

  it('keeps standing work out of the done count and in its own group', () => {
    const groups = groupTasks([
      { id: 1, subject: 'Ship', status: 'completed', blockedBy: [] },
      { id: 2, subject: 'Write', status: 'pending', blockedBy: [] },
      { ...standing(3, 1, 1), status: 'failed' },
      standing(4, 1, 1),
    ]);

    expect(groups.standing.map((task) => task.id)).toEqual([3, 4]);
    expect(groups).toMatchObject({ done: 1, failed: 0, total: 2 });
    expect(groupTasks([standing(4, 1, 1)])).toMatchObject({ total: 0, done: 0 });
  });

  it('lists in_progress work first so a running task is never folded away', () => {
    const groups = groupTasks([
      { id: 1, subject: 'A', status: 'pending', blockedBy: [] },
      { id: 2, subject: 'B', status: 'pending', blockedBy: [] },
      { id: 3, subject: 'C', status: 'in_progress', blockedBy: [] },
    ]);
    expect(groups.active.map((task) => task.id)).toEqual([3, 1, 2]);
  });

  it("counts this window's runs and rolls over at the zone's midnight with no update", () => {
    const task = standing(1, 1, 2);
    // Sydney is UTC+11 in November: 12:59Z is 23:59 on the 24th, 13:00Z is midnight.
    expect(runsThisWindow(task, Date.parse('2026-11-24T12:59:00.000Z'))).toBe(2);
    expect(runsThisWindow(task, Date.parse('2026-11-24T13:00:00.000Z'))).toBe(0);
    expect(runsThisWindow({ ...task, runs: undefined }, Date.parse('2026-11-24T01:00:00.000Z'))).toBe(0);
    expect(timeboxLabel(task, Date.parse('2026-11-24T12:00:00.000Z'))).toEqual({
      text: 'Window ends tonight',
      past: false,
    });
  });

  it('hides a finished one-off timebox and flags an overrun one', () => {
    const task: WebTask = {
      id: 5,
      subject: 'Ship',
      status: 'in_progress',
      blockedBy: [],
      timebox: { window: '2h', anchor: '2026-11-24T00:00:00.000Z', zone: 'UTC' },
    };
    expect(timeboxLabel(task, Date.parse('2026-11-24T01:45:00.000Z'))).toEqual({
      text: 'Timebox, soon, ends 02:00',
      past: false,
    });
    expect(timeboxLabel(task, Date.parse('2026-11-24T02:00:00.000Z'))?.past).toBe(true);
    expect(timeboxLabel({ ...task, status: 'completed' }, Date.parse('2026-11-24T02:00:00.000Z'))).toBeUndefined();
    const dated = { ...task, timebox: { window: '2026-11-30', anchor: '2026-11-24T00:00:00.000Z', zone: 'UTC' } };
    expect(timeboxLabel(dated, Date.parse('2026-11-24T01:00:00.000Z'))?.text).toBe('Timebox, later, ends Mon 30 Nov');
  });
});

describe('task detail projection, permissions, and formatting helpers', () => {
  it('parses createdAt, startedAt, and delegation metadata/result fields', () => {
    const parsed = parseTasksPayload({
      rev: 5,
      tasks: [
        {
          id: 9,
          subject: 'Audit build',
          status: 'failed',
          createdAt: '2026-11-20T10:00:00.000Z',
          updatedAt: '2026-11-20T10:15:00.000Z',
          startedAt: '2026-11-20T10:02:00.000Z',
          delegation: {
            agent: 'po-developer',
            identity: 'faris-po-developer-2',
            state: 'failed',
            model: 'claude-sonnet-4-5',
            startedAt: '2026-11-20T10:02:05.000Z',
            endedAt: '2026-11-20T10:14:55.000Z',
            result: {
              status: 'failed',
              error: 'Tests failed',
              output: '1 failed test',
              durationMs: 770_000,
              toolCount: 8,
            },
          },
        },
        {
          id: 10,
          subject: 'Bad result dropped',
          status: 'in_progress',
          delegation: {
            agent: 'po-developer',
            state: 'running',
            result: { status: 123 },
          },
        },
      ],
    })!;
    expect(parsed.tasks[0]).toMatchObject({
      id: 9,
      createdAt: '2026-11-20T10:00:00.000Z',
      startedAt: '2026-11-20T10:02:00.000Z',
      delegation: {
        agent: 'po-developer',
        identity: 'faris-po-developer-2',
        state: 'failed',
        model: 'claude-sonnet-4-5',
        startedAt: '2026-11-20T10:02:05.000Z',
        endedAt: '2026-11-20T10:14:55.000Z',
        result: {
          status: 'failed',
          error: 'Tests failed',
          output: '1 failed test',
          durationMs: 770_000,
          toolCount: 8,
        },
      },
    });
    expect(parsed.tasks[1]?.delegation).not.toHaveProperty('result');
  });

  it('enforces edit, message, and remove permissions consistently', () => {
    const base = (overrides: Partial<WebTask>): WebTask => ({
      id: 1,
      subject: 'Work',
      status: 'pending',
      blockedBy: [],
      ...overrides,
    });
    expect(canEditTask(base({ status: 'pending' }))).toBe(true);
    expect(canEditTask(base({ status: 'in_progress' }))).toBe(true);
    expect(canEditTask(base({ status: 'failed' }))).toBe(true);
    expect(canEditTask(base({ status: 'completed' }))).toBe(false);

    expect(canMessageTaskAgent(base({ delegation: { agent: 'dev', state: 'running' } }))).toBe(true);
    expect(canMessageTaskAgent(base({ delegation: { agent: 'dev', state: 'requested' } }))).toBe(true);
    expect(canMessageTaskAgent(base({ delegation: { agent: 'dev', state: 'failed' } }))).toBe(false);
    expect(canMessageTaskAgent(base({ delegation: { agent: 'dev', state: 'completed' } }))).toBe(false);
    expect(canMessageTaskAgent(base({ delegation: { state: 'running' } }))).toBe(false);

    expect(canRemoveTask(base({ status: 'pending' }))).toBe(true);
    expect(canRemoveTask(base({ status: 'failed', delegation: { agent: 'dev', state: 'failed' } }))).toBe(true);
    expect(canRemoveTask(base({ status: 'in_progress', delegation: { agent: 'dev', state: 'running' } }))).toBe(false);
    expect(canRemoveTask(base({ status: 'in_progress', delegation: { agent: 'dev', state: 'requested' } }))).toBe(
      false,
    );
    expect(canRemoveTask(base({ status: 'completed' }))).toBe(false);
  });

  it('formats timestamps safely for <7d, >=7d, and invalid inputs without duplicating dates', () => {
    const now = Date.parse('2026-11-24T12:00:00.000Z');
    const rel = () => '5m ago';

    expect(formatTaskTimestamp(undefined, now, 'en-US', rel)).toBeNull();
    expect(formatTaskTimestamp('not-a-date', now, 'en-US', rel)).toBeNull();

    const recent = formatTaskTimestamp('2026-11-24T11:55:00.000Z', now, 'en-US', rel)!;
    expect(recent.short).toBe('5m ago');
    expect(recent.inline).toBe(`5m ago · ${recent.tooltip}`);
    expect(recent.tooltip).not.toContain('2026-11-24T');

    const older = formatTaskTimestamp('2026-11-10T09:30:00.000Z', now, 'en-US', rel)!;
    expect(older.short).toBe(older.tooltip);
    expect(older.inline).toBe(older.tooltip);
    expect(older.inline).not.toContain('·');

    const lastYear = formatTaskTimestamp('2025-03-04T09:41:00.000Z', now, 'en-US', rel)!;
    expect(lastYear.tooltip).toContain('2025');
  });

  it('formats completed run durations cleanly', () => {
    expect(formatDurationMs(undefined)).toBeNull();
    expect(formatDurationMs(-5)).toBeNull();
    expect(formatDurationMs(Number.NaN)).toBeNull();
    expect(formatDurationMs(400)).toBe('<1s');
    expect(formatDurationMs(14_600)).toBe('15s');
    expect(formatDurationMs(120_000)).toBe('2m');
    expect(formatDurationMs(135_000)).toBe('2m 15s');
    expect(formatDurationMs(3_900_000)).toBe('1h 05m');
  });
});

describe('person-authored prompts and standing status choices', () => {
  it('quotes subject, description, and message text so quotes and newlines stay unambiguous', () => {
    const task: WebTask = { id: 4, subject: 'Old', status: 'pending', blockedBy: [] };
    const instruction = taskEditInstruction(task, {
      subject: 'Say "hi"',
      description: 'line one\nline two',
      status: 'pending',
    });
    expect(instruction).toContain('set subject to "Say \\"hi\\""');
    expect(instruction).toContain('set description to "line one\\nline two"');
    expect(taskMessageInstruction(4, 'worker', ' use "v2"\nnow ')).toContain(': "use \\"v2\\"\\nnow"');
  });

  it('hides completed for standing tasks unless a run can be recorded', () => {
    const timebox = { window: '1d', target: 2 } as WebTask['timebox'];
    const base: WebTask = { id: 1, subject: 'Routine', status: 'pending', blockedBy: [], timebox };
    expect(taskStatusChoices(base)).not.toContain('completed');
    expect(taskStatusChoices({ ...base, status: 'in_progress' })).toContain('completed');
    expect(
      taskStatusChoices({ ...base, status: 'in_progress', delegation: { agent: 'worker', state: 'running' } }),
    ).not.toContain('completed');
    expect(taskStatusChoices({ ...base, timebox: undefined })).toContain('completed');
  });

  it('builds phone-first focus and daily target edit instructions while preserving today count', () => {
    const now = Date.parse('2026-11-24T01:00:00.000Z');
    const routine: WebTask = {
      id: 7,
      subject: 'Check inbox',
      status: 'pending',
      blockedBy: [],
      timebox: { window: '1d', target: 2, anchor: '2026-11-24T00:00:00.000Z', zone: 'Australia/Sydney' },
    };
    const instruction = taskEditInstruction(
      routine,
      { subject: 'Check inbox', description: '', status: 'pending', focusedToday: true, target: 3 },
      now,
    );
    expect(instruction).toContain('metadata.focus');
    expect(instruction).toContain('2026-11-24');
    expect(instruction).toContain('daily timebox target to 3');

    const focused: WebTask = { ...routine, metadata: { focus: { day: '2026-11-24', rank: 1 } } };
    const unfocused = taskEditInstruction(
      focused,
      { subject: 'Check inbox', description: '', status: 'pending', focusedToday: false, target: 2 },
      now,
    );
    expect(unfocused).toContain('metadata.focus to null');
  });
});

it('sends typed paging requests and ignores late same-revision replies without acknowledging hidden work', () => {
  const paging = { active: 6, blocked: 1, page: 1, pages: 2, offPage: 3, generation: 'g', sequence: 0, next: 'a1:2' };
  const first = parseTasksPayload({ tasks: [{ id: 1, subject: 'one', status: 'pending' }], rev: 3, paging })!;
  const sent: unknown[] = [];
  requestActivityPage((id, message) => sent.push([id, message]), 's', first.paging!, paging.next);
  expect(sent).toEqual([
    ['s', { type: 'task_graph', payload: { generation: 'g', sequence: 0, continuation: 'a1:2' } }],
  ]);
  const second = reduceTasksPayload(first, { tasks: [], rev: 3, paging: { ...paging, page: 2, sequence: 1 } });
  expect(reduceTasksPayload(second, first)).toBe(second);
  expect(reduceTasksPayload(second, { ...first, paging: { ...paging, generation: 'reconnected' } }).paging?.page).toBe(
    1,
  );
  const pending = markTaskPending(first, 1, 'edit', 'Change', 100);
  expect(reduceTasksPayload(pending, { ...second, rev: 4 }).pending?.[1]).toBeDefined();
  expect(parseTasksPayload({ ...first, paging: { ...paging, page: 9 } })).toBeNull();
});

describe('task read lifecycle', () => {
  const row = { id: 1, subject: 'One', status: 'pending', blockedBy: [], delegation: { runId: 'run' } };
  const version = { generation: 'a', rev: 2 };
  const frame = {
    ...version,
    tasks: [row],
    preview: [row],
    summary: {
      total: 17,
      completed: 16,
      inProgress: 0,
      waiting: 0,
      pending: 1,
      failed: 0,
      recurring: 0,
      runningDelegations: 0,
    },
    capabilities: { version: 1, list: true, detail: true, relationships: true, refresh: true },
  };
  const current = () => tasks.select(tasks.store.state, 'one');
  afterEach(() => {
    tasks.reset();
    vi.useRealTimers();
    bindSessionApiWorkspace(() => undefined);
  });
  it('does not notify either store on replay but accepts same-revision changes', () => {
    for (const [store, channel] of [
      [tasks, tasksChannel],
      [nativeTasks, nativeChannel],
    ] as const) {
      const read = () => store.select(store.store.state, 'one');
      channel.apply('one', channel.parse(frame)!);
      const first = read();
      const listener = vi.fn();
      const subscription = store.store.subscribe(listener);
      try {
        channel.apply('one', channel.parse(structuredClone(frame))!);
        expect(read()).toBe(first);
        expect(listener).not.toHaveBeenCalled();
        channel.apply('one', channel.parse({ ...frame, summary: { ...frame.summary, total: 18 } })!);
        expect(read().summary?.total).toBe(18);
        expect(read().tasks[0]).toBe(first.tasks[0]);
        channel.apply('one', channel.parse({ ...frame, capabilities: undefined })!);
        expect(read().capabilities).toBeUndefined();
        expect(listener).toHaveBeenCalledTimes(2);
      } finally {
        subscription.unsubscribe();
        store.reset();
      }
    }
  });
  it('retains identical reads, failures and pending acknowledgments', () => {
    const loading = startTaskRead({ rev: 0, tasks: [] });
    const ready = reduceTasksPayload(loading, parseTasksPayload(frame)!);
    const pending = markTaskPending(ready, 1, 'edit', 'change', 1);
    expect(reduceTasksPayload(pending, parseTasksPayload(frame)!)).toBe(pending);
    for (const initial of [loading, pending]) {
      const reading = startTaskRead(initial, 'request');
      expect(startTaskRead(reading, 'request')).toBe(reading);
      expect(startTaskRead(reading, 'other')).not.toBe(reading);
      const failed = failTaskRead(reading);
      expect(failTaskRead(failed)).toBe(failed);
      expect(reduceTasksPayload(failed, parseTasksPayload(frame)!)).toEqual(initial === pending ? pending : ready);
    }
  });
  it('keeps recurring-only sessions visible across hosts and rejects invalid totals', () => {
    const recurring = { ...frame, summary: { ...frame.summary, total: 0, completed: 0, pending: 0, recurring: 1 } };
    for (const [store, channel] of [
      [tasks, tasksChannel],
      [nativeTasks, nativeChannel],
    ] as const) {
      expect(channel.parse({ ...frame, summary: { ...frame.summary, total: -1 } })).toBeNull();
      channel.apply('one', channel.parse(recurring)!);
      expect(store.select(store.store.state, 'one')).toMatchObject({ readState: 'ready', summary: recurring.summary });
      store.reset();
    }
  });
  it('bounds silent legacy loading without reporting a fabricated empty graph', () => {
    vi.useFakeTimers();
    const release = subscribeTaskReads('one');
    expect(current().readState).toBe('loading');
    vi.advanceTimersByTime(10000);
    expect(current().readState).toBe('unavailable');
    tasksChannel.apply('one', { tasks: [], rev: 0 });
    expect(current().readState).toBe('empty');
    expect(current().summary).toBeUndefined();
    release();
  });
  it('retains last good data on refresh failure and fences receipts from mutations and resets', () => {
    tasksChannel.apply('one', tasksChannel.parse(frame)!);
    expect(current()).toMatchObject({ readState: 'ready', summary: frame.summary, preview: [row] });
    tasks.update('one', (s) => markTaskPending(s, 1, 'edit', 'change', 0));
    reconnectTaskReads('one');
    expect(current().readState).toBe('refreshing');
    tasksChannel.apply('one', { tasks: [], rev: 0, error: 'unavailable' });
    expect(current()).toMatchObject({ readState: 'ready', refreshError: 'unavailable', tasks: [row] });
    const send = vi.fn();
    requestTaskRefresh(send, 'one');
    const refreshRequestId = current().awaitingRefresh;
    expect(send).toHaveBeenCalledWith('one', {
      type: 'task_graph',
      payload: { action: 'refresh', requestId: refreshRequestId },
    });
    tasksChannel.apply('one', { ...frame, refreshRequestId: 'old' });
    expect(current().readState).toBe('refreshing');
    tasksChannel.apply('one', { ...frame, refreshRequestId, rev: 3, tasks: [] });
    expect(current().pending?.[1]).toBeDefined();
    expect(current().readState).toBe('ready');
    tasksChannel.apply('one', { generation: 'b', rev: 0, tasks: [] });
    tasksChannel.apply('one', frame);
    expect(current()).toMatchObject({ generation: 'b', rev: 0, readState: 'empty' });
  });
  it('reads off-page detail, group cursors and relations with scoped caching and retryable errors', async () => {
    bindSessionApiWorkspace(() => 'w');
    tasksChannel.apply('one', frame);
    const task = { ...row, id: 17 };
    const fetcher = vi.fn(async (path: string) =>
      Response.json(
        path.endsWith('/17')
          ? { ...version, task, blockerCount: 1, dependantCount: 0 }
          : path.endsWith('/18')
            ? { error: 'missing' }
            : { ...version, items: [task] },
      ),
    );
    const reads = createTaskQueries('one', fetcher);
    expect(await reads.detail(17)).toMatchObject({ task });
    await reads.detail(17);
    expect(fetcher).toHaveBeenCalledTimes(1);
    await reads.list('completed', 'a+b');
    await reads.relations(17, 'blockers');
    expect(fetcher.mock.calls.map(([path]) => path)).toEqual(
      ['/17', '?group=completed&cursor=a%2Bb&limit=20', '/17/relations?direction=blockers&limit=20'].map(
        (path) => '/api/workspaces/w/sessions/one/plugins/task/tasks' + path,
      ),
    );
    expect(await reads.detail(18)).toEqual({ error: 'missing' });
    await reads.detail(18);
    expect(fetcher).toHaveBeenCalledTimes(5);
    tasksChannel.apply('one', { ...frame, rev: 3 });
    expect(await reads.detail(17)).toEqual({ error: 'unavailable' });
    reads.dispose();
  });
  it('aborts only the replaced or unmounted session and fences late deliveries', async () => {
    bindSessionApiWorkspace(() => 'w');
    for (const id of ['one', 'two']) tasksChannel.apply(id, frame);
    const signals: AbortSignal[] = [];
    const fetcher = async (_path: string, init?: RequestInit) => {
      signals.push(init!.signal!);
      return Response.json({ ...version, items: [row] });
    };
    const a = createTaskQueries('one', fetcher),
      b = createTaskQueries('two', fetcher);
    const late = a.list('active'),
      other = b.list('active');
    tasksChannel.apply('one', { ...frame, generation: 'b', rev: 0 });
    expect(signals.map((signal) => signal.aborted)).toEqual([true, false]);
    expect(await late).toEqual({ error: 'unavailable' });
    expect(await other).toMatchObject({ items: [row] });
    a.dispose();
    b.dispose();
    expect(signals[1]?.aborted).toBe(true);
  });
});
