import { Effect } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import sessionCompactHook from '../src/extensions/workspaces/sessions/(backend)/hook/sessionCompact.server';
import sessionTreeHook from '../src/extensions/workspaces/sessions/(backend)/hook/sessionTree.server';
import taskRoot from '../src/extensions/workspaces/sessions/(backend)/root.server';
import type { Task } from '../src/models/task';
import type { Timebox } from '../src/models/timebox';
import { emptyReminderState, planReminder, reminderItems, type ReminderState } from '../src/services/taskReminder';

const HOUR = 60 * 60 * 1000;
const ZONE = 'UTC';
const T0 = Date.parse('2026-07-31T08:00:00.000Z');

const task = (patch: Partial<Task>): Task =>
  ({ id: 1, subject: 'Ship it', status: 'pending', updatedAt: '2026-07-31T07:00:00.000Z', ...patch }) as Task;

const box = (window: string, anchor = '2026-07-31T07:00:00.000Z', extra: Partial<Timebox> = {}): Timebox => ({
  window,
  anchor,
  zone: ZONE,
  ...extra,
});
/** Run the planner like the delivery does: commit `next` when nothing is sent or the append succeeds. */
function step(state: ReminderState, tasks: Task[], now: number) {
  const plan = planReminder(state, reminderItems(tasks, now, ZONE), now);
  return { sent: plan.send, state: plan.next };
}

describe('task reminder anti-spam', () => {
  it('stays silent on creation, sends on escalation, once per overrun shift, then stops', () => {
    const tasks = [task({ timebox: box('2026-07-31T12:00:00.000Z') })];
    let { sent, state } = step({ ...emptyReminderState(), primed: true }, tasks, T0);
    expect(sent).toBeUndefined();
    ({ sent, state } = step(state, tasks, T0 + 1 * HOUR));
    expect(sent).toBeUndefined();
    ({ sent, state } = step(state, tasks, T0 + 3 * HOUR));
    expect(sent).toContain('- #1 Ship it (timebox #1, soon, ends 12:00)');
    ({ sent, state } = step(state, tasks, T0 + 3 * HOUR + 60_000));
    expect(sent).toBeUndefined();
    ({ sent, state } = step(state, tasks, T0 + 4 * HOUR));
    expect(sent).toContain('- #1 Ship it (timebox #2, overrun, ends 14:00)');
    const sends: number[] = [];
    for (let hour = 4.25; hour <= 40; hour += 0.25) {
      const result = step(state, tasks, T0 + hour * HOUR);
      state = result.state;
      if (result.sent) sends.push(hour);
    }
    expect(sends).toEqual([6, 8, 10]);
  });

  it('flags a pending task waiting on a failed blocker', () => {
    const blocker = task({ id: 1, status: 'failed' });
    const dependent = task({ id: 2, subject: 'Deploy', blockedBy: [1] });
    const { sent } = step(emptyReminderState(), [blocker, dependent], T0);
    expect(sent).toContain('- #2 Deploy (blocked by failed #1)');
  });
  it('throttles a second escalation and keeps it for after the gap', () => {
    const anchor = '2026-07-31T02:00:00.000Z';
    const tasks = [
      task({ timebox: box('2026-07-31T10:00:00.000Z', anchor) }),
      task({ id: 2, timebox: box('2026-07-31T10:04:00.000Z', anchor) }),
    ];
    let { state } = step({ ...emptyReminderState(), primed: true }, tasks, T0 - HOUR);
    let sent: string | undefined;
    const later = task({ id: 2, timebox: box('2026-07-31T18:00:00.000Z', anchor) });
    ({ sent, state } = step(state, tasks.slice(0, 1).concat(later), T0));
    expect(sent).toContain('#1');
    ({ sent, state } = step(state, tasks, T0 + 5 * 60_000));
    expect(sent).toBeUndefined();
    ({ sent, state } = step(state, tasks, T0 + 15 * 60_000));
    expect(sent).toContain('#2');
  });

  it('touching a task restarts its repeats and completing it clears silently', () => {
    const timebox = box('2026-07-31T07:30:00.000Z', '2026-07-31T05:00:00.000Z');
    let { sent, state } = step(emptyReminderState(), [task({ timebox })], T0);
    expect(sent).toContain('overrun');
    ({ sent, state } = step(state, [task({ timebox, updatedAt: '2026-07-31T09:00:00.000Z' })], T0 + 2 * HOUR));
    expect(sent).toBeUndefined();
    ({ sent, state } = step(state, [task({ status: 'completed', timebox })], T0 + 9 * HOUR));
    expect(sent).toBeUndefined();
    expect(state.items).toEqual({});
  });

  it('flags in_progress work untouched for hours, and re-sends once after a reset', () => {
    const working = task({ status: 'in_progress', updatedAt: '2026-07-31T08:00:00.000Z' });
    let { sent, state } = step(emptyReminderState(), [working], T0);
    expect(sent).toBeUndefined();
    ({ sent, state } = step(state, [working], T0 + 2 * HOUR + 60_000));
    expect(sent).toContain('in_progress, untouched since 2026-07-31 08:00');
    ({ sent, state } = step({ ...state, primed: false }, [working], T0 + 2 * HOUR + 120_000));
    expect(sent).toContain('#1');
    ({ sent } = step(state, [working], T0 + 2 * HOUR + 180_000));
    expect(sent).toBeUndefined();
  });

  it('flags an open task whose delegation failed, and stops once it is reassigned', () => {
    const delegation = { requestId: 'r1', agent: 'po-developer' };
    const running = task({ delegation: { ...delegation, state: 'running' } });
    let { sent, state } = step({ ...emptyReminderState(), primed: true }, [running], T0);
    expect(sent).toBeUndefined();
    const failed = task({
      updatedAt: '2026-07-31T08:10:00.000Z',
      delegation: { ...delegation, state: 'failed', endedAt: '2026-07-31T08:10:00.000Z' },
    });
    ({ sent, state } = step(state, [failed], T0 + 10 * 60_000));
    expect(sent).toContain('- #1 Ship it (delegation failed at 2026-07-31 08:10)');
    const retried = task({ updatedAt: '2026-07-31T08:20:00.000Z', delegation: { ...delegation, state: 'running' } });
    ({ sent } = step(state, [retried], T0 + 20 * 60_000));
    expect(sent).toBeUndefined();
  });

  it('reminds standing work once per window when it gets close, and drops it at target', () => {
    const timebox = box('1d', '2026-07-31T00:00:00.000Z', { target: 2 });
    const tasks = [task({ timebox })];
    let { state } = step({ ...emptyReminderState(), primed: true }, tasks, T0);
    const sends: Array<[number, string]> = [];
    for (let hour = 0.25; hour <= 40; hour += 0.25) {
      const result = step(state, tasks, T0 + hour * HOUR);
      state = result.state;
      if (result.sent) sends.push([hour, result.sent]);
    }
    expect(sends.map(([hour]) => hour)).toEqual([14, 38]);
    expect(sends[0][1]).toContain('- #1 Ship it (0/2 this window, soon, ends 2026-08-01 00:00)');
    const done = task({ timebox, runs: { total: 2, lastDoneAt: '2026-07-31T07:00:00.000Z', window: 1, count: 2 } });
    expect(reminderItems([done], T0, ZONE)).toEqual([]);
  });

  it('sends one wrap-up note per standing run past its limit, even at target, and never for a delegated run', () => {
    const timebox = box('1d', '2026-07-31T00:00:00.000Z', { target: 1 });
    const runs = { total: 1, lastDoneAt: '2026-07-31T07:00:00.000Z', window: 1, count: 1 };
    const running = task({ status: 'in_progress', timebox, runs, startedAt: '2026-07-31T08:00:00.000Z' });
    let { sent, state } = step({ ...emptyReminderState(), primed: true }, [running], T0 + 29 * 60_000);
    expect(sent).toBeUndefined();
    ({ sent, state } = step(state, [running], T0 + 30 * 60_000));
    expect(sent).toContain('- #1 Ship it (routine run started 08:00, over its 30m limit;');
    const edited = { ...running, updatedAt: '2026-07-31T09:00:00.000Z' };
    for (const hour of [1, 2, 5]) expect(step(state, [edited], T0 + hour * HOUR).sent).toBeUndefined();
    const delegated = { ...running, delegation: { agent: 'helper', state: 'running' } } as Task;
    expect(reminderItems([delegated], T0 + HOUR, ZONE).some((item) => item.kind === 'wrapup')).toBe(false);
  });
});

describe('task lifecycle hooks', () => {
  const makeRoot = () => ({
    reminder: {
      reset: vi.fn(),
      sync: vi.fn().mockResolvedValue(undefined),
    },
  });

  it('orders compaction reset after runner context restoration', () => {
    const fake = makeRoot();
    const hook = Effect.runSync(Effect.provideService(sessionCompactHook.make, taskRoot.tag, fake as never));
    expect(hook.after).toEqual(['restore-runner-compaction-context']);
  });

  it('resets and syncs reminders only on completed or legacy statusless navigation', async () => {
    const fake = makeRoot();
    const hook = Effect.runSync(Effect.provideService(sessionTreeHook.make, taskRoot.tag, fake as never));
    const handle = hook.handle as (event?: { status?: 'started' | 'completed' | 'aborted' | 'failed' }) => unknown;
    await handle({ status: 'started' });
    await handle({ status: 'aborted' });
    await handle({ status: 'failed' });
    expect(fake.reminder.reset).not.toHaveBeenCalled();
    expect(fake.reminder.sync).not.toHaveBeenCalled();
    await handle({ status: 'completed' });
    expect(fake.reminder.reset).toHaveBeenCalledTimes(1);
    expect(fake.reminder.sync).toHaveBeenCalledTimes(1);
    await handle({});
    expect(fake.reminder.reset).toHaveBeenCalledTimes(2);
    expect(fake.reminder.sync).toHaveBeenCalledTimes(2);
  });
});
