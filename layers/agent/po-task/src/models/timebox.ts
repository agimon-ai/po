/**
 * Timebox math: one window model for one-off and standing work.
 *
 * Everything here is pure and computed from the stored timebox and `now`, so the
 * counter and the current window never need a write when the clock moves.
 */

import {
  DAY_MS,
  HOUR_MS,
  MINUTE_MS,
  TIMEBOX_ISO_SHIFT,
  TIMEBOX_MAX_MS,
  TIMEBOX_MIN_MS,
  TIMEBOX_SOON_MS,
  TIMEBOX_STANDING_MIN_MS,
  TIMEBOX_TARGET_MAX,
} from '../constants/task';

/** What a caller sends. A bare string is shorthand for `{ window }`. */
export interface TimeboxInput {
  /** `30m` | `2h` | `1d` | `1w`, an ISO datetime with offset, a local `YYYY-MM-DD`, or a local `HH:MM`. */
  window: string;
  /** Roll step once a window ends, `Nm|Nh|Nd|Nw`. Defaults to the window length, `1d` for dates and HH:MM, `2h` for ISO. */
  shift?: string;
  /** Runs owed per window, 1 to 24. Present means standing work that never finishes. */
  target?: number;
}

export interface Timebox extends TimeboxInput {
  /** When the window or shift was last set, UTC ISO. Never tool input. */
  anchor: string;
  /** IANA zone captured when set, so every viewer computes the same window. */
  zone: string;
}

export const MAX_RUN_DETAIL_LENGTH = 240;

/** Runs recorded on standing work: the window counter they were recorded in and how many. */
export interface TimeboxRuns {
  total: number;
  lastDoneAt: string;
  window: number;
  count: number;
  /** When the last recorded run entered in_progress (or delegated start). */
  lastStartedAt?: string;
  /** Optional bounded completion note from the last recorded run. */
  lastNote?: string;
  /** Optional bounded self-reported reference from the last recorded run (never verified proof). */
  lastReportedRef?: string;
}

export interface TimeboxRunDetail {
  readonly startedAt?: string;
  readonly note?: string;
  readonly reportedRef?: string;
}

export interface TimeboxWindow {
  /** 1-based; 2 and up means the first window ended and the box rolled. */
  counter: number;
  start: number;
  end: number;
}

export type TimeboxBucket = 'overrun' | 'soon' | 'today' | 'later';

const DURATION = /^(\d+)([mhdw])$/;
const HH_MM = /^([01]\d|2[0-3]):([0-5]\d)$/;
const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/;
// Same explicit-offset rule as po-calendar: a datetime without Z or +-HH:MM is ambiguous.
const ISO_DATETIME = /^(\d{4})-(\d{2})-(\d{2})T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/i;
const UNIT_MS: Record<string, number> = { m: MINUTE_MS, h: HOUR_MS, d: DAY_MS, w: 7 * DAY_MS };

function isTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone });
    return true;
  } catch {
    // An unknown zone name is the only way this constructor throws.
    return false;
  }
}

/** The person's zone when it is a real IANA name, else UTC. Never the host's implicit zone. */
export function safeZone(timeZone: string | undefined): string {
  return timeZone && isTimeZone(timeZone) ? timeZone : 'UTC';
}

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

/** Local calendar day (YYYY-MM-DD) of an instant in a zone. */
export function localDay(at: string | number, timeZone: string): string {
  return wallParts(new Date(at).getTime(), timeZone).day;
}

/** The YYYY-MM-DD key `days` after `day`. */
export function addDays(day: string, days: number): string {
  const [year, month, date] = day.split('-').map(Number);
  return new Date(Date.UTC(year ?? 1970, (month ?? 1) - 1, (date ?? 1) + days)).toISOString().slice(0, 10);
}

/**
 * Epoch ms of a local wall-clock time in a zone. Two offset passes settle DST: a time skipped by a
 * spring-forward gap lands just after the gap instead of throwing.
 */
export function zonedInstant(day: string, hour: number, minute: number, timeZone: string): number {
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

/** Same local wall-clock time `days` calendar days later, so a daily box stays at 17:00 across DST. */
function shiftDays(at: number, days: number, timeZone: string): number {
  const wall = wallParts(at, timeZone);
  return zonedInstant(addDays(wall.day, days), wall.hour, wall.minute, timeZone);
}

/** A duration string in ms and whether it moves in calendar days, or undefined when malformed. */
function duration(value: string): { ms: number; calendar: boolean; days: number } | undefined {
  const match = DURATION.exec(value);
  if (!match) return undefined;
  const count = Number(match[1]);
  const unit = match[2] ?? 'm';
  const ms = count * (UNIT_MS[unit] ?? MINUTE_MS);
  const calendar = unit === 'd' || unit === 'w';
  return { ms, calendar, days: calendar ? ms / DAY_MS : 0 };
}

function isRealDate(year: string, month: string, day: string): boolean {
  const date = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)));
  return (
    date.getUTCFullYear() === Number(year) &&
    date.getUTCMonth() === Number(month) - 1 &&
    date.getUTCDate() === Number(day)
  );
}

function windowForm(window: string): 'duration' | 'time' | 'date' | 'iso' | undefined {
  if (DURATION.test(window)) return 'duration';
  if (HH_MM.test(window)) return 'time';
  const date = DATE_ONLY.exec(window);
  if (date) return isRealDate(date[1] ?? '', date[2] ?? '', date[3] ?? '') ? 'date' : undefined;
  const iso = ISO_DATETIME.exec(window);
  return iso && Number.isFinite(Date.parse(window)) && isRealDate(iso[1] ?? '', iso[2] ?? '', iso[3] ?? '')
    ? 'iso'
    : undefined;
}

function defaultShift(window: string): string {
  const form = windowForm(window);
  if (form === 'duration') return window;
  return form === 'iso' ? TIMEBOX_ISO_SHIFT : '1d';
}

/** When the first window ends. Standing day or week boxes align to local midnight of the anchor day. */
function firstEnd(box: Timebox): number {
  const anchor = Date.parse(box.anchor);
  const zone = safeZone(box.zone);
  const form = windowForm(box.window);
  if (form === 'iso') return Date.parse(box.window);
  if (form === 'date') return zonedInstant(addDays(box.window, 1), 0, 0, zone);
  if (form === 'time') {
    const [hour, minute] = box.window.split(':').map(Number);
    const today = zonedInstant(localDay(anchor, zone), hour ?? 0, minute ?? 0, zone);
    return today > anchor ? today : zonedInstant(addDays(localDay(anchor, zone), 1), hour ?? 0, minute ?? 0, zone);
  }
  const length = duration(box.window);
  if (!length) return anchor;
  if (!length.calendar) return anchor + length.ms;
  if (box.target === undefined) return shiftDays(anchor, length.days, zone);
  return zonedInstant(addDays(localDay(anchor, zone), length.days), 0, 0, zone);
}

function step(at: number, shift: NonNullable<ReturnType<typeof duration>>, times: number, zone: string): number {
  return shift.calendar ? shiftDays(at, shift.days * times, zone) : at + shift.ms * times;
}

/**
 * The current window and its 1-based counter. Before the first end the counter is 1; after it the
 * window rolls by `shift`, found in O(1) with at most a one-step correction for calendar shifts.
 */
export function timeboxWindow(box: Timebox, now: number): TimeboxWindow {
  const zone = safeZone(box.zone);
  const shift = duration(box.shift ?? defaultShift(box.window)) ?? { ms: DAY_MS, calendar: true, days: 1 };
  const end1 = firstEnd(box);
  if (now < end1) {
    const anchor = Date.parse(box.anchor);
    const start = box.target === undefined ? Math.min(anchor, end1) : step(end1, shift, -1, zone);
    return { counter: 1, start, end: end1 };
  }
  let rolled = Math.floor((now - end1) / shift.ms);
  while (rolled > 0 && step(end1, shift, rolled, zone) > now) rolled -= 1;
  while (step(end1, shift, rolled + 1, zone) <= now) rolled += 1;
  return { counter: rolled + 2, start: step(end1, shift, rolled, zone), end: step(end1, shift, rolled + 1, zone) };
}

export function isStanding(task: { timebox?: { target?: number } }): boolean {
  return task.timebox?.target !== undefined;
}

/** Runs recorded in this window; a stale or malformed count reads as 0. */
export function runsInWindow(task: { runs?: Partial<TimeboxRuns> }, counter: number): number {
  const count = task.runs?.window === counter ? task.runs.count : 0;
  return typeof count === 'number' && Number.isFinite(count) ? count : 0;
}

/** Epoch ms when a window enters the `soon` urgency bucket. Shared by classification and wake arming. */
export function timeboxSoonAt(_box: Timebox, window: TimeboxWindow): number {
  return window.end - Math.min(TIMEBOX_SOON_MS, (window.end - window.start) / 4);
}

/** A coarse urgency bucket, so nothing downstream ticks a countdown. */
export function timeboxBucket(box: Timebox, window: TimeboxWindow, now: number): TimeboxBucket {
  if (box.target === undefined && window.counter > 1) return 'overrun';
  if (now >= timeboxSoonAt(box, window)) return 'soon';
  const zone = safeZone(box.zone);
  // Minus 1 ms: an end-of-day window ends at midnight tomorrow but still belongs to today.
  return localDay(window.end - 1, zone) === localDay(now, zone) ? 'today' : 'later';
}

/** Optional window-scoped daily focus rank from `task.metadata.focus`; auto-expires at local midnight or window rollover. */
export function taskFocusRank(
  task: { metadata?: Record<string, unknown>; timebox?: Timebox },
  now: number,
  timeZone?: string,
): number | undefined {
  const focus = task.metadata?.['focus'];
  if (!focus || typeof focus !== 'object' || Array.isArray(focus)) return undefined;
  const entry = focus as Record<string, unknown>;
  const rank = typeof entry['rank'] === 'number' && Number.isFinite(entry['rank']) ? entry['rank'] : 0;
  if (typeof entry['day'] === 'string') {
    const zone = safeZone(task.timebox?.zone ?? timeZone);
    return entry['day'] === localDay(now, zone) ? rank : undefined;
  }
  if (typeof entry['window'] === 'number' && task.timebox) {
    return entry['window'] === timeboxWindow(task.timebox, now).counter ? rank : undefined;
  }
  return undefined;
}

/** Why a timebox input is invalid, or undefined when it is fine. */
export function timeboxError(input: string | TimeboxInput, now: number, timeZone: string): string | undefined {
  const box = typeof input === 'string' ? { window: input } : input;
  const form = windowForm(box.window);
  if (!form) {
    return `timebox window must be a duration (30m, 2h, 1d, 1w), an ISO datetime with offset, a local date YYYY-MM-DD, or a local time HH:MM, got "${box.window}"`;
  }
  const standing = box.target !== undefined;
  if (standing && (!Number.isInteger(box.target) || (box.target ?? 0) < 1 || (box.target ?? 0) > TIMEBOX_TARGET_MAX)) {
    return `timebox target must be a whole number from 1 to ${TIMEBOX_TARGET_MAX}`;
  }
  const minimum = standing ? TIMEBOX_STANDING_MIN_MS : TIMEBOX_MIN_MS;
  for (const [field, value] of [
    ['window', form === 'duration' ? box.window : undefined],
    ['shift', box.shift],
  ] as const) {
    if (value === undefined) continue;
    const length = duration(value);
    if (!length) return `timebox ${field} must look like 30m, 2h, 1d or 1w, got "${value}"`;
    if (length.ms < minimum || length.ms > TIMEBOX_MAX_MS) {
      return `timebox ${field} must be from ${standing ? '1h' : '15m'} to 12w${standing ? ' for standing work' : ''}, got "${value}"`;
    }
  }
  if ((form === 'iso' || form === 'date') && !standing) {
    const end = firstEnd({ ...box, anchor: new Date(now).toISOString(), zone: timeZone });
    if (end <= now) return `timebox "${box.window}" has already ended`;
  }
  return undefined;
}

/** A validated input as stored: ISO normalized to UTC, anchored at `now` in `zone`. */
export function toTimebox(input: string | TimeboxInput, now: string, zone: string): Timebox {
  const box = typeof input === 'string' ? { window: input } : input;
  const window = windowForm(box.window) === 'iso' ? new Date(box.window).toISOString() : box.window;
  return {
    window,
    ...(box.shift !== undefined ? { shift: box.shift } : {}),
    ...(box.target !== undefined ? { target: box.target } : {}),
    anchor: now,
    zone,
  };
}

function normalizeRunDetail(value: string | undefined): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed.slice(0, MAX_RUN_DETAIL_LENGTH) : undefined;
}

/** Record one run on standing work at `now`; the caller returns the task to pending. */
export function recordTimeboxRun(
  task: { timebox?: Timebox; runs?: TimeboxRuns; startedAt?: string },
  now: string,
  detail?: TimeboxRunDetail,
): TimeboxRuns {
  const counter = task.timebox ? timeboxWindow(task.timebox, Date.parse(now)).counter : 1;
  const lastStartedAt = detail?.startedAt ?? task.startedAt;
  const lastNote = normalizeRunDetail(detail?.note);
  const lastReportedRef = normalizeRunDetail(detail?.reportedRef);
  return {
    total: (task.runs?.total ?? 0) + 1,
    lastDoneAt: now,
    window: counter,
    count: runsInWindow(task, counter) + 1,
    ...(lastStartedAt ? { lastStartedAt } : {}),
    ...(lastNote ? { lastNote } : {}),
    ...(lastReportedRef ? { lastReportedRef } : {}),
  };
}
