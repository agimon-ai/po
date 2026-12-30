import type { t as translate } from '@agimon-ai/po-core/web';
/*
 * The task graph's store-free half: payload parsing, grouping, and the prompts a
 * cockpit edit becomes. It holds no store or framework import, so the web store
 * (tasksStore.ts) and the native store (tasksStore.native.ts) share it unchanged.
 */
import type { SessionFrameSender } from '@agimon-ai/po-core/web';

import {
  DAY_MS,
  HOUR_MS,
  MINUTE_MS,
  TASK_ACK_TIMEOUT_MS,
  TIMEBOX_ISO_SHIFT,
  TIMEBOX_SOON_MS,
  TIMEBOX_TARGET_MAX,
} from '../../../../../../constants/task';
import { TASKS_CHANNEL_TYPE } from '../../../../../../types/webTasks';
import type {
  ActivityPage,
  WebTask,
  WebTaskDelegationResult,
  WebTaskSummary,
  WebTasksPayload,
  WebTimebox,
  WebTimeboxRuns,
} from '../../../../../../types/webTasks';

/** A cockpit request the agent has not visibly applied yet. Messages are not tracked. */
export interface TaskAck {
  action: 'edit' | 'removal' | 'retry';
  /** The prompt that was sent, so Resend repeats it exactly. */
  message: string;
  sentRev: number;
  sentAt: number;
  /** The task as it was when sent; any later change at a newer rev means it landed. */
  before: string;
}

export type TaskReadState = 'loading' | 'ready' | 'empty' | 'refreshing' | 'unavailable';

export interface TasksSession extends WebTasksPayload {
  readState?: TaskReadState;
  refreshError?: 'unavailable';
  awaitingRefresh?: string;
  retiredGenerations?: string[];
  fromPreview?: boolean;
  pending?: Readonly<Record<number, TaskAck>>;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseDelegationResult(value: unknown): WebTaskDelegationResult | undefined {
  if (!isRecord(value) || typeof value.status !== 'string') return undefined;
  const result: WebTaskDelegationResult = { status: value.status };
  if (typeof value.error === 'string') result.error = value.error;
  if (typeof value.output === 'string') result.output = value.output;
  if (typeof value.durationMs === 'number' && Number.isFinite(value.durationMs)) result.durationMs = value.durationMs;
  if (typeof value.toolCount === 'number' && Number.isFinite(value.toolCount)) result.toolCount = value.toolCount;
  return result;
}

export function parseTask(value: unknown): WebTask | null {
  if (!isRecord(value) || !isCount(value.id) || value.id === 0 || typeof value.subject !== 'string') return null;
  if (!['pending', 'in_progress', 'completed', 'failed'].includes(String(value.status))) return null;
  const task: WebTask = {
    id: value.id,
    subject: value.subject,
    status: value.status as WebTask['status'],
    blockedBy: Array.isArray(value.blockedBy)
      ? value.blockedBy.filter((id): id is number => isCount(id) && id > 0)
      : [],
  };
  if (typeof value.description === 'string') task.description = value.description;
  if (typeof value.activeForm === 'string') task.activeForm = value.activeForm;
  if (typeof value.owner === 'string') task.owner = value.owner;
  if (typeof value.createdAt === 'string') task.createdAt = value.createdAt;
  if (typeof value.updatedAt === 'string') task.updatedAt = value.updatedAt;
  if (typeof value.startedAt === 'string') task.startedAt = value.startedAt;
  if (isRecord(value.delegation)) {
    task.delegation = {};
    const runId = value.delegation.runId;
    const validRun = typeof runId === 'string' && runId.trim() !== '' && !/[/?#\s]/.test(runId);
    if (validRun) task.delegation.runId = runId;
    if (typeof value.delegation.agent === 'string') task.delegation.agent = value.delegation.agent;
    if ((runId === undefined || validRun) && typeof value.delegation.identity === 'string')
      task.delegation.identity = value.delegation.identity;
    if (typeof value.delegation.state === 'string') task.delegation.state = value.delegation.state;
    if (typeof value.delegation.model === 'string') task.delegation.model = value.delegation.model;
    if (typeof value.delegation.startedAt === 'string') task.delegation.startedAt = value.delegation.startedAt;
    if (typeof value.delegation.endedAt === 'string') task.delegation.endedAt = value.delegation.endedAt;
    const result = parseDelegationResult(value.delegation.result);
    if (result) task.delegation.result = result;
  }
  const timebox = parseTimebox(value.timebox);
  if (timebox) task.timebox = timebox;
  const runs = parseRuns(value.runs);
  if (runs) task.runs = runs;
  if (isRecord(value.metadata) && isRecord(value.metadata.focus)) {
    task.metadata = { focus: { ...value.metadata.focus } };
  }
  return task;
}

function parseTimebox(value: unknown): WebTimebox | undefined {
  if (!isRecord(value)) return undefined;
  const { window, shift, target, anchor, zone } = value;
  if (typeof window !== 'string' || typeof anchor !== 'string' || typeof zone !== 'string') return undefined;
  return {
    window,
    anchor,
    zone,
    ...(typeof shift === 'string' ? { shift } : {}),
    ...(Number.isInteger(target) ? { target: target as number } : {}),
  };
}

function parseRuns(value: unknown): WebTimeboxRuns | undefined {
  if (!isRecord(value)) return undefined;
  const { total, lastDoneAt, window, count, lastStartedAt, lastNote, lastReportedRef } = value;
  if (
    typeof total !== 'number' ||
    typeof lastDoneAt !== 'string' ||
    typeof window !== 'number' ||
    typeof count !== 'number'
  )
    return undefined;
  return {
    total,
    lastDoneAt,
    window,
    count,
    ...(typeof lastStartedAt === 'string' ? { lastStartedAt } : {}),
    ...(typeof lastNote === 'string' ? { lastNote } : {}),
    ...(typeof lastReportedRef === 'string' ? { lastReportedRef } : {}),
  };
}

/*
 * ponytail: a validation-free mirror of timeboxWindow / timeboxBucket in models/timebox.ts, because web
 * plugin code may import only types and constants. tests/timeboxMirror.test.ts pins the two together;
 * move the math into a shared browser-safe module if a third copy is ever needed.
 */
const DURATION = /^(\d+)([mhdw])$/;
const HH_MM = /^(\d{2}):(\d{2})$/;
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
const UNIT_MS: Record<string, number> = { m: MINUTE_MS, h: HOUR_MS, d: DAY_MS, w: 7 * DAY_MS };

function wallParts(at: number, timeZone: string) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(new Date(at));
  const part = (type: string) => parts.find((entry) => entry.type === type)?.value ?? '00';
  return {
    day: `${part('year')}-${part('month')}-${part('day')}`,
    hour: Number(part('hour')),
    minute: Number(part('minute')),
    second: Number(part('second')),
  };
}

function addDays(day: string, days: number): string {
  const [year, month, date] = day.split('-').map(Number);
  return new Date(Date.UTC(year ?? 1970, (month ?? 1) - 1, (date ?? 1) + days)).toISOString().slice(0, 10);
}

function zonedInstant(day: string, hour: number, minute: number, timeZone: string): number {
  const [year, month, date] = day.split('-').map(Number);
  const guess = Date.UTC(year ?? 1970, (month ?? 1) - 1, date ?? 1, hour, minute);
  const offset = (at: number) => {
    const wall = wallParts(at, timeZone);
    const [y, m, d] = wall.day.split('-').map(Number);
    return (
      Date.UTC(y ?? 1970, (m ?? 1) - 1, d ?? 1, wall.hour, wall.minute, wall.second) - Math.floor(at / 1000) * 1000
    );
  };
  return guess - offset(guess - offset(guess));
}

function duration(value: string): { ms: number; days: number } | undefined {
  const match = DURATION.exec(value);
  if (!match) return undefined;
  const ms = Number(match[1]) * (UNIT_MS[match[2] ?? 'm'] ?? MINUTE_MS);
  return { ms, days: match[2] === 'd' || match[2] === 'w' ? ms / DAY_MS : 0 };
}

function step(at: number, shift: { ms: number; days: number }, times: number, zone: string): number {
  if (!shift.days) return at + shift.ms * times;
  const wall = wallParts(at, zone);
  return zonedInstant(addDays(wall.day, shift.days * times), wall.hour, wall.minute, zone);
}

function firstEnd(box: WebTimebox, zone: string): number {
  const anchor = Date.parse(box.anchor);
  const anchorDay = wallParts(anchor, zone).day;
  const time = HH_MM.exec(box.window);
  if (time) {
    const today = zonedInstant(anchorDay, Number(time[1]), Number(time[2]), zone);
    return today > anchor ? today : zonedInstant(addDays(anchorDay, 1), Number(time[1]), Number(time[2]), zone);
  }
  if (DATE_ONLY.test(box.window)) return zonedInstant(addDays(box.window, 1), 0, 0, zone);
  const length = duration(box.window);
  if (!length) return Date.parse(box.window);
  if (!length.days) return anchor + length.ms;
  if (box.target === undefined) return step(anchor, length, 1, zone);
  return zonedInstant(addDays(anchorDay, length.days), 0, 0, zone);
}

/** The current window of a timebox: 1-based counter and [start, end) in epoch ms. */
export function timeboxWindow(box: WebTimebox, now: number): { counter: number; start: number; end: number } {
  const zone = box.zone;
  const fallback = DURATION.test(box.window)
    ? box.window
    : HH_MM.test(box.window) || DATE_ONLY.test(box.window)
      ? '1d'
      : TIMEBOX_ISO_SHIFT;
  const shift = duration(box.shift ?? fallback) ?? { ms: DAY_MS, days: 1 };
  const end1 = firstEnd(box, zone);
  if (now < end1) {
    const start = box.target === undefined ? Math.min(Date.parse(box.anchor), end1) : step(end1, shift, -1, zone);
    return { counter: 1, start, end: end1 };
  }
  let rolled = Math.floor((now - end1) / shift.ms);
  while (rolled > 0 && step(end1, shift, rolled, zone) > now) rolled -= 1;
  while (step(end1, shift, rolled + 1, zone) <= now) rolled += 1;
  return { counter: rolled + 2, start: step(end1, shift, rolled, zone), end: step(end1, shift, rolled + 1, zone) };
}

export type TimeboxBucket = 'overrun' | 'soon' | 'today' | 'later';

export function timeboxBucket(
  box: WebTimebox,
  window: { counter: number; start: number; end: number },
  now: number,
): TimeboxBucket {
  if (box.target === undefined && window.counter > 1) return 'overrun';
  if (window.end - now <= Math.min(TIMEBOX_SOON_MS, (window.end - window.start) / 4)) return 'soon';
  return wallParts(window.end - 1, box.zone).day === wallParts(now, box.zone).day ? 'today' : 'later';
}

/** Runs recorded in the current window; a count from an earlier window reads as 0 with no task update. */
export function runsThisWindow(task: WebTask, now: number): number {
  if (!task.timebox || !task.runs) return 0;
  return task.runs.window === timeboxWindow(task.timebox, now).counter ? task.runs.count : 0;
}

/**
 * The row and detail label for a timebox, and whether it is past due (a one-off box that rolled). Buckets and a
 * fixed end time, never a countdown. Completed one-off work has no label. Standing work gets only its window end,
 * since the row and detail show its runs beside it.
 */
export function timeboxLabel(
  task: WebTask,
  now: number,
  t: typeof translate = (_key, fallback, vars) =>
    fallback.replace(/\{(\w+)\}/gu, (match, key: string) => String(vars?.[key] ?? match)),
  locale = 'en-GB',
): { text: string; past: boolean } | undefined {
  const box = task.timebox;
  if (!box || (box.target === undefined && task.status === 'completed')) return undefined;
  const window = timeboxWindow(box, now);
  const bucket = timeboxBucket(box, window, now);
  // A window that ends at local midnight belongs to the day before it: "ends tonight" or "ends Fri 12 Jun".
  const wall = wallParts(window.end, box.zone);
  const midnight = wall.hour === 0 && wall.minute === 0;
  const shown = midnight ? window.end - 1 : window.end;
  const sameDay = wallParts(shown, box.zone).day === wallParts(now, box.zone).day;
  const ends =
    midnight && sameDay
      ? t('task.timebox.endsTonight', 'ends tonight')
      : t('task.timebox.endsAt', 'ends {time}', {
          time: new Date(shown)
            .toLocaleString(locale, {
              timeZone: box.zone,
              ...(midnight ? {} : { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }),
              ...(sameDay ? {} : { weekday: 'short', day: 'numeric', month: 'short' }),
            })
            .replace(',', ''),
        });
  if (box.target !== undefined) {
    return { text: t('task.timebox.window', 'Window {ends}', { ends }), past: false };
  }
  const buckets = {
    overrun: t('task.timebox.overrun', 'overrun'),
    soon: t('task.timebox.soon', 'soon'),
    today: t('task.timebox.today', 'today'),
    later: t('task.timebox.later', 'later'),
  };
  const head =
    window.counter > 1
      ? t('task.timebox.overrunWindow', 'Timebox #{count}, overrun', { count: window.counter })
      : t('task.timebox.bucket', 'Timebox, {bucket}', { bucket: buckets[bucket] });
  return { text: t('task.timebox.label', '{head}, {ends}', { head, ends }), past: bucket === 'overrun' };
}

/** Active rows the panel shows before it folds the rest behind "Show N more". */
export const VISIBLE_ACTIVE_TASKS = 3;

/**
 * The panel's groups. Standing work never finishes, so it stays out of the done count.
 * Active work lists in_progress tasks first, so a running task is never folded away.
 */
export function groupTasks(sessionTasks: readonly WebTask[]) {
  const active: WebTask[] = [];
  const history: WebTask[] = [];
  const standing: WebTask[] = [];
  for (const task of sessionTasks) {
    if (task.timebox?.target !== undefined) standing.push(task);
    else if (task.status === 'pending' || task.status === 'in_progress') active.push(task);
    else if (task.status === 'completed' || task.status === 'failed') history.push(task);
  }
  active.sort((a, b) => Number(b.status === 'in_progress') - Number(a.status === 'in_progress'));
  const failed = history.filter((task) => task.status === 'failed').length;
  return { active, history, standing, failed, done: history.length - failed, total: active.length + history.length };
}

export function requestActivityPage(
  send: SessionFrameSender,
  sessionId: string,
  paging: ActivityPage,
  continuation?: string,
) {
  if (!continuation) return;
  send(sessionId, {
    type: TASKS_CHANNEL_TYPE,
    payload: { continuation, sequence: paging.sequence, generation: paging.generation },
  });
}

function validGeneration(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '' && value.length <= 128;
}

function validPage(input: unknown): input is ActivityPage {
  if (!isRecord(input) || !validGeneration(input.generation)) return false;
  return (
    ['active', 'blocked', 'page', 'pages', 'offPage', 'sequence'].every(
      (k) => Number.isSafeInteger(input[k]) && Number(input[k]) >= 0,
    ) &&
    Number(input.page) > 0 &&
    Number(input.page) <= Number(input.pages) &&
    ['previous', 'next'].every((k) => input[k] === undefined || typeof input[k] === 'string') &&
    (input.refreshed === undefined || typeof input.refreshed === 'boolean')
  );
}

export function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

export function validSummary(summary: unknown): summary is WebTaskSummary {
  return (
    isRecord(summary) &&
    ['total', 'completed', 'inProgress', 'waiting', 'pending', 'failed', 'recurring', 'runningDelegations'].every(
      (key) => isCount(summary[key]),
    )
  );
}

/** Narrows a hub frame to a task graph payload; null when it is not one. */
export function parseTasksPayload(input: unknown): WebTasksPayload | null {
  if (!isRecord(input) || !Array.isArray(input.tasks) || !isCount(input.rev)) return null;
  const tasks = input.tasks.map(parseTask).filter((task): task is WebTask => task !== null);
  const result: WebTasksPayload = { tasks, rev: input.rev };
  if (input.paging !== undefined) {
    if (!validPage(input.paging)) return null;
    result.paging = input.paging;
  }
  if (input.summary !== undefined) {
    if (!validSummary(input.summary)) return null;
    result.summary = input.summary;
  }
  if (Array.isArray(input.preview)) result.preview = input.preview.map(parseTask).filter((task) => task !== null);
  const caps = input.capabilities;
  if (
    isRecord(caps) &&
    caps.version === 1 &&
    caps.list === true &&
    caps.detail === true &&
    caps.relationships === true &&
    caps.refresh === true
  )
    result.capabilities = { version: 1, list: true, detail: true, relationships: true, refresh: true };
  if (input.generation !== undefined) {
    if (!validGeneration(input.generation)) return null;
    result.generation = input.generation;
  }
  if (typeof input.refreshRequestId === 'string') result.refreshRequestId = input.refreshRequestId;
  if (input.error === 'unavailable') result.error = input.error;
  return result;
}

function confirmedState(payload: WebTasksPayload) {
  // Standing work is counted separately from one-off totals.
  const count = payload.summary
    ? payload.summary.total + payload.summary.recurring
    : payload.tasks.length || payload.paging?.offPage;
  return count ? 'ready' : 'empty';
}

// Compare normalized wire values by content, independent of object key order.
function sameValue(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (Array.isArray(left))
    return Array.isArray(right) && left.length === right.length && left.every((item, i) => sameValue(item, right[i]));
  if (!isRecord(left) || !isRecord(right)) return false;
  return (
    Object.keys(left).every((key) => sameValue(left[key], right[key])) &&
    Object.keys(right).every((key) => right[key] === undefined || Object.hasOwn(left, key))
  );
}

function retainSession(current: TasksSession, next: TasksSession): TasksSession {
  if (next.tasks !== current.tasks) {
    const previous = new Map(current.tasks.map((task) => [task.id, task]));
    next.tasks = next.tasks.map((task) => {
      const before = previous.get(task.id);
      return before && sameValue(before, task) ? before : task;
    });
  }
  return sameValue(current, next) ? current : next;
}

export function startTaskRead(current: TasksSession, requestId?: string): TasksSession {
  const cached = current.readState === 'ready' || current.readState === 'empty' || current.readState === 'refreshing';
  return retainSession(current, {
    ...current,
    readState: cached ? 'refreshing' : 'loading',
    error: undefined,
    refreshError: undefined,
    awaitingRefresh: requestId,
  });
}

export function failTaskRead(current: TasksSession): TasksSession {
  if (current.readState === 'loading' || current.readState === 'unavailable' || !current.readState)
    return retainSession(current, {
      ...current,
      readState: 'unavailable',
      error: 'unavailable',
      awaitingRefresh: undefined,
    });
  return retainSession(current, {
    ...current,
    readState: confirmedState(current),
    refreshError: 'unavailable',
    awaitingRefresh: undefined,
  });
}

// A saved document hash is not a channel incarnation. Do not retire the live
// generation, acknowledge off-page tasks, or replace a current viewer page.
export function reduceTaskPreview(current: TasksSession, payload: WebTasksPayload): TasksSession {
  if (payload.rev < current.rev || (payload.generation && current.retiredGenerations?.includes(payload.generation)))
    return current;
  if (current.paging && current.rev === payload.rev && current.readState !== 'unavailable')
    return retainSession(current, { ...current, readState: confirmedState(current), refreshError: undefined });
  return retainSession(current, {
    ...payload,
    fromPreview: true,
    readState: confirmedState(payload),
    pending: current.pending,
    retiredGenerations: current.retiredGenerations,
  });
}

export function reduceTasksPayload(current: TasksSession, payload: WebTasksPayload): TasksSession {
  if (current.fromPreview && !payload.refreshRequestId && (payload.error || payload.rev < current.rev)) return current;
  const changed = !!payload.generation && payload.generation !== current.generation;
  if (payload.generation && current.retiredGenerations?.includes(payload.generation)) return current;
  if (payload.refreshRequestId && payload.refreshRequestId !== current.awaitingRefresh) return current;
  if (!payload.error && !changed && payload.rev < current.rev && (payload.rev !== 0 || payload.generation))
    return current;
  if (
    !changed &&
    current.paging &&
    payload.paging &&
    current.paging.generation === payload.paging.generation &&
    current.rev === payload.rev &&
    payload.paging.sequence < current.paging.sequence
  )
    return current;
  const retiredGenerations =
    changed && current.generation && !current.fromPreview
      ? [...(current.retiredGenerations ?? []), current.generation].slice(-8)
      : current.retiredGenerations;
  const base: TasksSession = { ...payload, ...(retiredGenerations && { retiredGenerations }) };
  const pending =
    payload.error || payload.refreshRequestId || changed ? current.pending : settleTaskAcks(current.pending, payload);
  if (pending) base.pending = pending;
  if (payload.error)
    return changed || current.readState === 'loading' || current.readState === 'unavailable'
      ? retainSession(current, { ...base, readState: 'unavailable' })
      : failTaskRead(current);
  if (current.awaitingRefresh && !payload.refreshRequestId && !changed)
    return retainSession(current, { ...base, readState: 'refreshing', awaitingRefresh: current.awaitingRefresh });
  return retainSession(current, { ...base, readState: confirmedState(payload) });
}

const taskFingerprint = (task: WebTask | undefined): string => (task ? JSON.stringify(task) : '');

/** Drops every request the agent applied: a newer rev where the task changed or is gone. */
function settleTaskAcks(
  pending: TasksSession['pending'],
  payload: WebTasksPayload,
): TasksSession['pending'] | undefined {
  if (!pending) return undefined;
  const open = Object.entries(pending).filter(
    ([id, ack]) =>
      payload.rev <= ack.sentRev ||
      (!!payload.paging && payload.paging.offPage > 0 && !payload.tasks.some((t) => t.id === Number(id))) ||
      taskFingerprint(payload.tasks.find((task) => task.id === Number(id))) === ack.before,
  );
  return open.length > 0 ? Object.fromEntries(open) : undefined;
}

export function markTaskPending(
  session: TasksSession,
  taskId: number,
  action: TaskAck['action'],
  message: string,
  now: number,
): TasksSession {
  const before = taskFingerprint(session.tasks.find((task) => task.id === taskId));
  return {
    ...session,
    pending: { ...session.pending, [taskId]: { action, message, sentRev: session.rev, sentAt: now, before } },
  };
}

/** Sending until the timeout, then not applied yet so the person can resend. */
export function taskAckState(ack: TaskAck, now: number): 'sending' | 'notApplied' {
  return now - ack.sentAt >= TASK_ACK_TIMEOUT_MS ? 'notApplied' : 'sending';
}

/** Same first-name presentation as the Agents panel, without changing routing identity. */
export function taskAgentName(delegation: WebTask['delegation']): string | undefined {
  const first = delegation?.identity?.split('-')[0];
  // ponytail: Older assignments keep the agent type; reassign to attach a named run.
  return first ? first.charAt(0).toUpperCase() + first.slice(1) : delegation?.agent;
}

/** Local YYYY-MM-DD for the task's timebox zone (or UTC). */
export function taskLocalDay(task: Pick<WebTask, 'timebox'>, now: number = Date.now()): string {
  return wallParts(now, task.timebox?.zone || 'UTC').day;
}

/** True when the task carries an active daily/window focus hint for `now`. */
export function isTaskFocusedToday(task: Pick<WebTask, 'metadata' | 'timebox'>, now: number = Date.now()): boolean {
  const focus = task.metadata?.['focus'];
  if (!isRecord(focus)) return false;
  if (typeof focus['day'] === 'string') return focus['day'] === taskLocalDay(task, now);
  return false;
}

/** The fields the cockpit lets a human change on a task. */
export interface TaskEditDraft {
  subject: string;
  description: string;
  status: WebTask['status'];
  focusedToday?: boolean;
  target?: number;
}

export function taskEditDraft(task: WebTask, now: number = Date.now()): TaskEditDraft {
  return {
    subject: task.subject,
    description: task.description ?? '',
    status: task.status,
    ...(task.timebox?.target !== undefined
      ? { focusedToday: isTaskFocusedToday(task, now), target: task.timebox.target }
      : {}),
  };
}

function changedFields(task: WebTask, draft: TaskEditDraft, now: number = Date.now()): string[] {
  const changes: string[] = [];
  const subject = draft.subject.trim();
  const description = draft.description.trim();
  if (subject && subject !== task.subject) changes.push(`set subject to ${JSON.stringify(subject)}`);
  if (description !== (task.description ?? '').trim()) {
    changes.push(description ? `set description to ${JSON.stringify(description)}` : 'clear the description');
  }
  if (draft.status !== task.status) changes.push(`set status to ${draft.status}`);
  if (
    task.timebox?.target !== undefined &&
    draft.target !== undefined &&
    Number.isInteger(draft.target) &&
    draft.target >= 1 &&
    draft.target <= TIMEBOX_TARGET_MAX &&
    draft.target !== task.timebox.target
  ) {
    changes.push(`set daily timebox target to ${draft.target} while keeping today's count`);
  }
  if (draft.focusedToday !== undefined && draft.focusedToday !== isTaskFocusedToday(task, now)) {
    changes.push(
      draft.focusedToday
        ? `focus it today by setting metadata.focus to {"day":${JSON.stringify(taskLocalDay(task, now))},"rank":1}`
        : 'clear today focus by setting metadata.focus to null',
    );
  }
  return changes;
}

/**
 * The agent stays the only writer of task state, so an edit leaves the cockpit
 * as one prompt naming exactly the fields the human changed. Nothing changed
 * means nothing to send.
 */
export function taskEditInstruction(task: WebTask, draft: TaskEditDraft, now: number = Date.now()): string | null {
  const changes = changedFields(task, draft, now);
  if (changes.length === 0) return null;
  return `Update task #${task.id}: ${changes.join('; ')}. Change nothing else and keep the dependency graph valid.`;
}

/** A follow-up is a question, not a retry. Never interpolate agent or run content. */
export function taskFollowUpDraft(task: Pick<WebTask, 'id' | 'status'>, t: typeof translate): string | null {
  return task.status === 'failed' ? taskRunDraft(task, t) || null : null;
}

/** A live run can fail after opening. The viewer exposes this question only on failure. */
export function taskRunDraft(task: Pick<WebTask, 'id'>, t: typeof translate): string {
  if (!Number.isSafeInteger(task.id) || task.id < 1) return '';
  return t('task.ui.followUpDraft', 'What happened with task #{id}, and what should we check next?', { id: task.id });
}

/** Retry restarts from the task's description, the durable brief; old run instructions are not replayed. */
export function taskRetryInstruction(task: Pick<WebTask, 'id' | 'delegation'>): string {
  const agent = task.delegation?.agent;
  return `Retry failed task #${task.id}: set it back to pending, then ${
    agent ? `assign it again to ${agent}` : 'work on it again'
  } using its description as the brief.`;
}

export function canRetryTask(task: Pick<WebTask, 'status'>): boolean {
  return task.status === 'failed';
}

/** Steering for the subagent that owns a delegated task. */
export function taskMessageInstruction(taskId: number, agent: string, message: string): string {
  return `Steer the ${agent} run working on task #${taskId} with this message, then update the task if its plan changed: ${JSON.stringify(message.trim())}`;
}

export function requestTaskMessage(
  send: SessionFrameSender,
  sessionId: string,
  taskId: number,
  agent: string,
  message: string,
): void {
  send(sessionId, { type: 'prompt', message: taskMessageInstruction(taskId, agent, message) });
}

export function taskRemovalInstruction(taskId: number): string {
  return `Remove task #${taskId}. Also remove or repair every dependency that references it so the remaining task graph is valid.`;
}

interface TaskAckStore {
  update(sessionId: string, updater: (current: TasksSession) => TasksSession): void;
}

/**
 * The requests whose result shows up in the graph, bound to one platform's store
 * so each send is tracked until a newer rev shows it applied. Web and native
 * each bind their own store; the logic stays here once.
 */
export function taskRequests(store: TaskAckStore, now: () => number = Date.now) {
  const sendTracked = (
    send: SessionFrameSender,
    sessionId: string,
    taskId: number,
    action: TaskAck['action'],
    message: string,
  ): void => {
    send(sessionId, { type: 'prompt', message });
    store.update(sessionId, (current) => markTaskPending(current, taskId, action, message, now()));
  };
  return {
    requestTaskEdit: (send: SessionFrameSender, sessionId: string, task: WebTask, draft: TaskEditDraft): boolean => {
      const message = taskEditInstruction(task, draft);
      if (message === null) return false;
      sendTracked(send, sessionId, task.id, 'edit', message);
      return true;
    },
    requestTaskRemoval: (send: SessionFrameSender, sessionId: string, taskId: number): void => {
      sendTracked(send, sessionId, taskId, 'removal', taskRemovalInstruction(taskId));
    },
    requestTaskRetry: (send: SessionFrameSender, sessionId: string, task: WebTask): void => {
      sendTracked(send, sessionId, task.id, 'retry', taskRetryInstruction(task));
    },
    resendTaskRequest: (send: SessionFrameSender, sessionId: string, taskId: number, ack: TaskAck): void => {
      sendTracked(send, sessionId, taskId, ack.action, ack.message);
    },
  };
}

export function isDelegationActive(task: { delegation?: { state?: string } }): boolean {
  const state = task.delegation?.state;
  return state === 'requested' || state === 'running';
}

const TASK_STATUS_CHOICES: readonly WebTask['status'][] = ['pending', 'in_progress', 'completed', 'failed'];

/**
 * Statuses a person may pick. A standing task records a run only when it is
 * `in_progress` without a live delegation, so `completed` is hidden otherwise.
 */
export function taskStatusChoices(
  task: Pick<WebTask, 'status' | 'timebox' | 'delegation'>,
): readonly WebTask['status'][] {
  const standing = task.timebox?.target !== undefined;
  if (!standing || (task.status === 'in_progress' && !isDelegationActive(task))) return TASK_STATUS_CHOICES;
  return TASK_STATUS_CHOICES.filter((status) => status !== 'completed');
}
export function canEditTask(task: Pick<WebTask, 'status'>): boolean {
  return task.status !== 'completed';
}

export function canMessageTaskAgent(task: Pick<WebTask, 'delegation'>): boolean {
  return Boolean(task.delegation?.agent) && isDelegationActive(task);
}

/**
 * UI policy: hide Remove while a delegation is active (matching the reducer's
 * refusal) and on completed tasks (consistent with Activity row menus).
 */
export function canRemoveTask(task: Pick<WebTask, 'status' | 'delegation'>): boolean {
  return canEditTask(task) && !isDelegationActive(task);
}

export interface FormattedTaskTimestamp {
  short: string;
  inline: string;
  tooltip: string;
}

/**
 * Formats an ISO timestamp without Intl.RelativeTimeFormat (Hermes-safe).
 * Uses relativeLabel only within 7 days so older dates do not duplicate.
 */
export function formatTaskTimestamp(
  iso: string | undefined,
  now: number,
  locale: string,
  relativeLabel: (ms: number, now: number) => string,
): FormattedTaskTimestamp | null {
  const ms = iso ? Date.parse(iso) : Number.NaN;
  if (!Number.isFinite(ms)) return null;
  const date = new Date(ms);
  const sameYear = date.getFullYear() === new Date(now).getFullYear();
  const absolute = date.toLocaleString(locale, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    ...(sameYear ? {} : { year: 'numeric' }),
  });
  if (Math.abs(now - ms) < 7 * DAY_MS) {
    const short = relativeLabel(ms, now);
    return { short, inline: `${short} · ${absolute}`, tooltip: absolute };
  }
  return { short: absolute, inline: absolute, tooltip: absolute };
}

/** Compact Hermes-safe duration formatter for completed runs. */
export function formatDurationMs(durationMs: number | undefined): string | null {
  if (durationMs === undefined || !Number.isFinite(durationMs) || durationMs < 0) return null;
  if (durationMs < 1000) return '<1s';
  if (durationMs < MINUTE_MS) return `${Math.round(durationMs / 1000)}s`;
  if (durationMs < HOUR_MS) {
    const minutes = Math.floor(durationMs / MINUTE_MS);
    const seconds = Math.floor((durationMs % MINUTE_MS) / 1000);
    return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
  }
  const hours = Math.floor(durationMs / HOUR_MS);
  const minutes = Math.floor((durationMs % HOUR_MS) / MINUTE_MS);
  return `${hours}h ${String(minutes).padStart(2, '0')}m`;
}

export function taskStatusLabel(status: string, t: typeof translate): string {
  const labels: Record<string, string> = {
    pending: t('task.status.pending', 'pending'),
    in_progress: t('task.status.inprogress', 'in progress'),
    completed: t('task.status.completed', 'completed'),
    failed: t('task.status.failed', 'failed'),
    deleted: t('task.status.deleted', 'deleted'),
    assigned: t('task.status.assigned', 'assigned'),
    requested: t('task.status.requested', 'requested'),
    running: t('task.status.running', 'running'),
    cancelled: t('task.status.cancelled', 'cancelled'),
    queued: t('task.status.queued', 'queued'),
  };
  return labels[status] ?? status;
}
