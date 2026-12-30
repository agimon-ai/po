import type { PoHeadlessSession } from '@agimon-ai/po-core/headless';

import {
  REMINDER_MAX_LINES,
  REMINDER_MAX_REPEATS,
  REMINDER_MIN_GAP_MS,
  REMINDER_REPEAT_BASE_MS,
  ROUTINE_RUN_LIMIT_LABEL,
} from '../../constants/task';
import { isStaleInProgress, type Task, wrapUpAt } from '../../models/task';
import { isStanding, runsInWindow, safeZone, timeboxBucket, timeboxWindow } from '../../models/timebox';
import type { ReminderItem, ReminderKind, ReminderMemory, ReminderPlan, ReminderState } from './type';

export type { ReminderItem, ReminderKind, ReminderMemory, ReminderPlan, ReminderState } from './type';

export const TASK_REMINDER_MESSAGE_TYPE = 'po-task-reminder';

const RANK: Record<ReminderKind, number> = { later: 0, today: 1, soon: 2, stale: 2, overrun: 3, wrapup: 4 };
const URGENT = 2;
const OPEN: ReadonlySet<string> = new Set(['pending', 'in_progress', 'failed']);

const clean = (text: string) => text.replace(/\s+/g, ' ').trim();

/** `YYYY-MM-DD HH:MM` in the zone. */
function localTime(at: number, timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  }).formatToParts(new Date(at));
  const part = (type: string) => parts.find((entry) => entry.type === type)?.value ?? '';
  return `${part('year')}-${part('month')}-${part('day')} ${part('hour')}:${part('minute')}`;
}

/** `HH:MM` when the end falls on today's local date, otherwise the full local time. */
function endText(end: number, at: number, timeZone: string): string {
  const text = localTime(end, timeZone);
  return text.slice(0, 10) === localTime(at, timeZone).slice(0, 10) ? text.slice(11) : text;
}

/**
 * Open tasks with a timebox (standing work only while under target), in_progress work untouched for hours, and
 * open tasks whose delegation failed or was cancelled, and pending tasks waiting on a failed blocker, each with a
 * coarse bucket. A standing run past its run
 * limit is a `wrapup` item, even once its target is met. Lines carry buckets and fixed times, never countdowns,
 * so equal state renders equal text. `timeZone` only formats stale times on tasks without a timebox; a timebox
 * carries its own zone.
 */
export function reminderItems(tasks: readonly Task[], at: number, timeZone?: string): ReminderItem[] {
  const zone = safeZone(timeZone);
  const items: ReminderItem[] = [];
  const failed = new Set(tasks.filter((task) => task.status === 'failed').map((task) => task.id));
  for (const task of tasks) {
    if (!OPEN.has(task.status)) continue;
    const box = task.timebox;
    const touchedAt = task.updatedAt ? Date.parse(task.updatedAt) : Number.NaN;
    const delegationState = task.delegation?.state;
    // A dead delegation leaves the task with nobody working it, whatever its status.
    const orphaned = delegationState === 'failed' || delegationState === 'cancelled';
    const stale = isStaleInProgress(task, at);
    // A pending task waiting on a failed blocker can never start on its own.
    const deadBlockers = task.status === 'pending' ? (task.blockedBy ?? []).filter((id) => failed.has(id)) : [];
    const stuck = stale || orphaned || deadBlockers.length > 0;
    // Tracked at rank 0 so going stale later reads as an escalation, not as a new (silent) item.
    if (!box && !stuck) {
      items.push({ id: task.id, rank: RANK.later, kind: 'later', updatedAt: task.updatedAt, line: '' });
      continue;
    }
    const details: string[] = [];
    let bucket: ReminderKind | undefined;
    let counter: number | undefined;
    const wrapAt = wrapUpAt(task);
    if (box && wrapAt !== undefined && at >= wrapAt) {
      const started = endText(Date.parse(task.startedAt ?? ''), at, box.zone);
      items.push({
        id: task.id,
        rank: RANK.wrapup,
        kind: 'wrapup',
        updatedAt: task.updatedAt,
        standing: true,
        line: `- #${task.id} ${clean(task.subject)} (routine run started ${started}, over its ${ROUTINE_RUN_LIMIT_LABEL} limit; finish and mark it completed, or mark it failed)`,
      });
      continue;
    }
    if (box) {
      const window = timeboxWindow(box, at);
      const runs = runsInWindow(task, window.counter);
      if (box.target !== undefined && runs >= box.target) continue;
      bucket = timeboxBucket(box, window, at);
      counter = window.counter;
      const label = box.target === undefined ? `timebox #${counter}` : `${runs}/${box.target} this window`;
      details.push(`${label}, ${bucket}, ends ${endText(window.end, at, box.zone)}`);
    }
    if (stale) details.push(`in_progress, untouched since ${localTime(touchedAt, box?.zone ?? zone)}`);
    if (orphaned) {
      const endedAt = task.delegation?.endedAt ? Date.parse(task.delegation.endedAt) : Number.NaN;
      const when = Number.isFinite(endedAt) ? ` at ${localTime(endedAt, box?.zone ?? zone)}` : '';
      details.push(`delegation ${delegationState}${when}`);
    }
    if (deadBlockers.length > 0) details.push(`blocked by failed ${deadBlockers.map((id) => `#${id}`).join(', ')}`);
    const kind: ReminderKind = bucket && (!stuck || RANK[bucket] >= RANK.stale) ? bucket : 'stale';
    items.push({
      id: task.id,
      rank: RANK[kind],
      kind,
      updatedAt: task.updatedAt,
      ...(counter === undefined ? {} : { window: counter }),
      ...(isStanding(task) ? { standing: true } : {}),
      line: `- #${task.id} ${clean(task.subject)} (${details.join('; ')})`,
    });
  }
  return items;
}

export function taskReminderNote(items: readonly ReminderItem[]): string {
  const shown = items
    .filter((item) => item.rank >= RANK.today)
    .toSorted((left, right) => right.rank - left.rank || left.id - right.id);
  const lines = shown.slice(0, REMINDER_MAX_LINES).map((item) => item.line);
  const hidden = shown.length - lines.length;
  if (hidden > 0) lines.push(`- ${hidden} more: list tasks to see them.`);
  return [
    '<system-reminder>',
    'Tasks that need attention:',
    ...lines,
    'This replaces any earlier task reminder. Act on these tasks (update, complete, mark failed, or change the timebox) instead of replying to this note.',
    '</system-reminder>',
  ].join('\n');
}

export function emptyReminderState(): ReminderState {
  return { primed: false, items: {} };
}

/**
 * The anti-spam policy, pure so it can be tested by clock. A note goes out only when an item escalates into
 * soon, stale or overrun, when an untouched one-off timebox rolls into another overrun window (once per shift),
 * when an untouched stale item is due a repeat (2 h, 4 h, 8 h), once per standing run that passes its run limit
 * (however it was ranked before), or once after a reset if anything is urgent.
 * Repeats stop after 3 until the task is touched. New items and new standing windows are recorded silently,
 * touching a task restarts its repeats, and notes are at least 15 minutes apart except right after a reset.
 */
export function planReminder(state: ReminderState, items: readonly ReminderItem[], now: number): ReminderPlan {
  const silent: Record<number, ReminderMemory> = {};
  const shown: Record<number, ReminderMemory> = {};
  let trigger = !state.primed && items.some((item) => item.rank >= URGENT);
  for (const item of items) {
    const previous = state.items[item.id];
    if (item.kind === 'wrapup') {
      // One note per run: it fires on entering wrapup, never repeats, and edits do not restart it.
      if (previous?.rank !== RANK.wrapup) trigger = true;
      silent[item.id] = { rank: item.rank, updatedAt: item.updatedAt, remindedAt: now, repeats: 0 };
      shown[item.id] = silent[item.id];
      continue;
    }
    const rolled = previous !== undefined && item.window !== previous.window;
    if (!previous || (rolled && item.standing)) {
      silent[item.id] = {
        rank: item.rank,
        updatedAt: item.updatedAt,
        window: item.window,
        remindedAt: now,
        repeats: 0,
      };
      shown[item.id] = silent[item.id];
      continue;
    }
    const touched = item.updatedAt !== previous.updatedAt;
    const base = touched ? { remindedAt: now, repeats: 0 } : previous;
    const escalated = item.rank > previous.rank && item.rank >= URGENT;
    const repeatDue =
      !touched &&
      base.repeats < REMINDER_MAX_REPEATS &&
      (item.kind === 'overrun'
        ? rolled
        : item.kind === 'stale' && now - base.remindedAt >= REMINDER_REPEAT_BASE_MS * 2 ** base.repeats);
    if (escalated || repeatDue) trigger = true;
    silent[item.id] = {
      rank: item.rank,
      updatedAt: item.updatedAt,
      window: item.window,
      remindedAt: base.remindedAt,
      repeats: base.repeats,
    };
    if (item.rank < URGENT) {
      shown[item.id] = silent[item.id];
      continue;
    }
    // Showing an item again at the same rank spends one repeat; a reset re-send does not.
    const repeats = escalated ? 0 : state.primed && !touched ? base.repeats + 1 : base.repeats;
    shown[item.id] = { rank: item.rank, updatedAt: item.updatedAt, window: item.window, remindedAt: now, repeats };
  }
  // An empty list (say, before the store has loaded) does not use up the one send owed after a reset.
  if (!trigger) return { next: { ...state, primed: state.primed || items.length > 0, items: silent } };
  // Leave state untouched while throttled, so the escalation still counts once the gap has passed.
  if (state.primed && state.lastSentAt !== undefined && now - state.lastSentAt < REMINDER_MIN_GAP_MS) {
    return { next: state };
  }
  return { send: taskReminderNote(items), next: { primed: true, lastSentAt: now, items: shown } };
}

type Append = (message: { type: string; text: string; display?: boolean }) => Promise<string | undefined>;

/**
 * Delivers task reminders as hidden history notes, mirroring po-team's roster delivery: never the system prompt
 * or request tail, so the prompt cache keeps every earlier byte. Writes at the next tool step, or right away
 * when idle; a write that returns no id keeps the old state, so the next boundary retries.
 */
export function createTaskReminderDelivery(
  read: (now: number) => readonly ReminderItem[],
  onError: (error: unknown) => void,
  clock = Date.now,
) {
  // ponytail: in memory only, so a server restart counts as a reset and may send one repeat note.
  let state = emptyReminderState();
  let boundary: ReturnType<NonNullable<PoHeadlessSession['registerCheckpointBoundary']>> | undefined;
  let tail: Promise<void> = Promise.resolve();
  const deliver = (append: Append): Promise<void> => {
    tail = tail
      .then(async () => {
        const now = clock();
        const plan = planReminder(state, read(now), now);
        if (plan.send === undefined) {
          state = plan.next;
          return;
        }
        const id = await append({ type: TASK_REMINDER_MESSAGE_TYPE, text: plan.send, display: false });
        if (id !== undefined) state = plan.next;
      })
      // A reminder is a hint and never fails a turn; the failure is reported and the next boundary retries.
      .catch(onError);
    return tail;
  };
  return {
    attach(session: PoHeadlessSession): void {
      if (boundary || !session.registerCheckpointBoundary) return;
      boundary = session.registerCheckpointBoundary(async (step) => {
        if (!step.signal?.aborted) await deliver((message) => step.appendMessage(message));
      });
    },
    /** Try an idle write now. */
    sync(): Promise<void> {
      const current = boundary;
      return current ? deliver((message) => current.appendMessage(message)) : Promise.resolve();
    },
    /** Compaction or navigation dropped the earlier note: send once more if anything is urgent. */
    reset(): void {
      state = { ...state, primed: false };
    },
    dispose(): void {
      boundary?.dispose();
      boundary = undefined;
    },
  };
}
