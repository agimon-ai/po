import { formatMessage, type LocaleTag } from '@agimon-ai/po-core/locale';
import { Cron } from 'croner';
import { Check } from 'typebox/value';

import { CALENDAR_LOCAL_TIME_PATTERN } from '../../constants/calendar';
import { CalendarScheduleSchema } from '../../schemas/calendar';
import type { CalendarSchedule } from '../../types/calendar';
import type { CalendarMissedRange } from './type';

const LOCAL_TIME = new RegExp(CALENDAR_LOCAL_TIME_PATTERN, 'u');

/**
 * Wall-clock time in an IANA zone as an instant. A time that daylight saving skips is refused, never shifted.
 * ponytail: twin of the editor's `calendarInstant` (frontend `_lib/calendarDates`), kept apart so the browser and
 * native bundles do not pull croner; fold them together if a shared pure module appears.
 */
export function localInstant(local: string, tz: string): number {
  const match = LOCAL_TIME.exec(local);
  if (!match)
    throw new Error('Give a one-off time as YYYY-MM-DDTHH:mm in the schedule zone, such as 2026-05-01T09:00.');
  const wanted = Date.parse(`${match[1]}T${match[2]}:${match[3] ?? '00'}Z`);
  if (!Number.isFinite(wanted)) throw new Error(`${local} is not a real date and time.`);
  const format = new Intl.DateTimeFormat('sv-SE', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
  let instant = wanted;
  for (let i = 0; i < 4; i++) {
    const delta = wanted - Date.parse(`${format.format(instant).replace(' ', 'T')}Z`);
    if (delta === 0) return instant;
    instant += delta;
  }
  throw new Error(`${local} does not exist in ${tz} because of a daylight saving change. Choose another time.`);
}

/**
 * An agent's schedule in stored form: a missing `tz` becomes the person's zone, and a local `once.at` becomes an
 * instant in that zone. Anything else passes through for `validateSchedule` to judge.
 */
export function resolveScheduleInput(schedule: unknown, personTimeZone: string | undefined): unknown {
  if (!schedule || typeof schedule !== 'object' || Array.isArray(schedule)) return schedule;
  const value = schedule as { kind?: unknown; at?: unknown; tz?: unknown };
  if (value.kind !== 'once' && value.kind !== 'cron') return schedule;
  const tz = value.tz ?? personTimeZone;
  if (typeof tz !== 'string')
    // Read by the person on the tool card and by the agent: state the fact, then the next step.
    throw new Error(
      'The timezone is not known yet. Ask the person for it, then pass schedule.tz as an IANA zone such as Australia/Sydney.',
    );
  new Intl.DateTimeFormat('en', { timeZone: tz }).format();
  return value.kind === 'once' && typeof value.at === 'string'
    ? { ...value, tz, at: localInstant(value.at, tz) }
    : { ...value, tz };
}

export function validateSchedule(schedule: CalendarSchedule): void {
  if (!Check(CalendarScheduleSchema, schedule)) throw new Error('Invalid calendar schedule');
  if (schedule.kind !== 'interval') new Intl.DateTimeFormat('en', { timeZone: schedule.tz }).format();
  if (schedule.kind === 'cron') {
    if (schedule.expr.trim().split(/\s+/u).length !== 5) throw new Error('Provide a five-field cron expression');
    new Cron(schedule.expr, { timezone: schedule.tz, paused: true });
  }
  if (schedule.kind === 'interval' && (schedule.randomDelaySeconds ?? 0) >= schedule.seconds)
    throw new Error('The random delay must be shorter than the interval.');
}

const maxDelayMs = (schedule: CalendarSchedule) => (schedule.randomDelaySeconds ?? 0) * 1000;
/** Whether the schedule adds a random delay to its nominal ticks. */
export const hasDelay = (schedule: CalendarSchedule) => maxDelayMs(schedule) > 0;
/**
 * The delay of one nominal tick: 0 up to `randomDelaySeconds`, clipped to end before the next tick. A pure function
 * of the schedule, the tick and the salt (the event id), so every recomputation agrees and nothing drifts.
 */
export function delayMs(schedule: CalendarSchedule, nominal: number, salt: string): number {
  const max = maxDelayMs(schedule);
  if (max === 0) return 0;
  // A one-off has no next tick to stay clear of.
  const gap =
    schedule.kind === 'once'
      ? Infinity
      : schedule.kind === 'interval'
        ? schedule.seconds * 1000
        : (new Cron(schedule.expr, { timezone: schedule.tz, paused: true }).nextRun(new Date(nominal))?.getTime() ??
            Infinity) - nominal;
  const cap = Math.min(max, gap - 1);
  let hash = 2166136261;
  for (const char of `${salt}:${nominal}`) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619) >>> 0;
  return hash % (cap + 1);
}
/** Where a nominal tick lands: the stored fire time and, for a delayed schedule, the tick it came from. */
export function placeDue(
  schedule: CalendarSchedule,
  nominal: number | null,
  salt: string,
): { nextDueAt: number | null; nominalDueAt?: number } {
  if (nominal === null) return { nextDueAt: null };
  return hasDelay(schedule)
    ? {
        nextDueAt: nominal + delayMs(schedule, nominal, salt),
        nominalDueAt: nominal,
      }
    : { nextDueAt: nominal };
}

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/** Plain language for fixed daily/weekly times. Preserve the exact rule for any other recurrence. */
export function describeCron(
  expr: string,
  tz: string,
  t: (key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) => string = (
    _key,
    fallback,
    vars,
  ) => formatMessage(fallback, vars),
  locale?: LocaleTag,
): { full: string; compact: string } {
  const fields = /^(\d{1,2})\s+(\d{1,2})\s+\*\s+\*\s+(\*|[0-7]|sun|mon|tue|wed|thu|fri|sat)$/iu.exec(expr.trim());
  const location = (tz.split('/').at(-1) ?? tz).replaceAll('_', ' ');
  if (fields) {
    const [, minutes, hours, day] = fields;
    const minute = Number(minutes);
    const hour = Number(hours);
    if (minute <= 59 && hour <= 23) {
      const time = locale
        ? new Intl.DateTimeFormat(locale, { hour: 'numeric', minute: '2-digit', timeZone: 'UTC' }).format(
            Date.UTC(2026, 0, 1, hour, minute),
          )
        : `${hour % 12 || 12}:${String(minute).padStart(2, '0')} ${hour < 12 ? 'am' : 'pm'}`;
      const weekday = /^\d$/u.test(day!)
        ? WEEKDAYS[Number(day) % WEEKDAYS.length]
        : WEEKDAYS.find((name) => name.slice(0, 3).toLowerCase() === day?.toLowerCase());
      const weekdays: Record<string, string> = {
        Sunday: t('calendar.schedule.weekday.sunday', 'Sunday'),
        Monday: t('calendar.schedule.weekday.monday', 'Monday'),
        Tuesday: t('calendar.schedule.weekday.tuesday', 'Tuesday'),
        Wednesday: t('calendar.schedule.weekday.wednesday', 'Wednesday'),
        Thursday: t('calendar.schedule.weekday.thursday', 'Thursday'),
        Friday: t('calendar.schedule.weekday.friday', 'Friday'),
        Saturday: t('calendar.schedule.weekday.saturday', 'Saturday'),
      };
      return {
        full: weekday
          ? t('calendar.schedule.weekly', 'Every {weekday} at {time} ({tz})', {
              weekday: weekdays[weekday]!,
              time,
              tz,
            })
          : t('calendar.schedule.daily', 'Every day at {time} ({tz})', { time, tz }),
        compact: weekday
          ? t('calendar.schedule.weeklyCompact', '{weekday}s at {time} · {location}', {
              weekday: weekdays[weekday]!,
              time,
              location,
            })
          : t('calendar.schedule.dailyCompact', 'Daily at {time} · {location}', { time, location }),
      };
    }
  }
  return {
    full: t('calendar.schedule.cron', 'Cron {expr} ({tz})', { expr, tz }),
    compact: t('calendar.schedule.customCompact', 'Custom recurrence · {location}', { location }),
  };
}
/** Strictly after `after`, except a once schedule returned only if still in the future. */
export function nextDue(schedule: CalendarSchedule, after: number): number | null {
  validateSchedule(schedule);
  if (schedule.kind === 'once') return schedule.at > after ? schedule.at : null;
  if (schedule.kind === 'interval') return after + schedule.seconds * 1000;
  return new Cron(schedule.expr, { timezone: schedule.tz, paused: true }).nextRun(new Date(after))?.getTime() ?? null;
}
/** Interval events are immediate. Once and cron events preserve their specified first tick. */
export function firstDue(schedule: CalendarSchedule, now: number): number | null {
  validateSchedule(schedule);
  return schedule.kind === 'interval' ? now : schedule.kind === 'once' ? schedule.at : nextDue(schedule, now);
}
/** The first instant of the calendar day after `at` in `tz`. A skipped midnight lands within its DST gap. */
export function nextLocalDay(at: number, tz: string): number {
  const format = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    second: 'numeric',
    hourCycle: 'h23',
  });
  const wall = (instant: number) => {
    const part = (type: string) => Number(format.formatToParts(instant).find((p) => p.type === type)?.value);
    return Date.UTC(part('year'), part('month') - 1, part('day'), part('hour'), part('minute'), part('second'));
  };
  const local = new Date(wall(at));
  const midnight = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate() + 1);
  const guess = Math.floor(at / 1000) * 1000 + midnight - local.getTime();
  return guess + midnight - wall(guess);
}
/** Compress a downtime range without losing its first, last or count. `now` itself is not missed. */
export function missedRange(schedule: CalendarSchedule, first: number, now: number, salt = ''): CalendarMissedRange {
  if (!hasDelay(schedule)) return missedNominal(schedule, first, now);
  // Ticks nominally older than the longest delay have certainly fired; walk only the remainder.
  const early = missedNominal(schedule, first, now - maxDelayMs(schedule));
  let { count, last } = early;
  let cursor = early.next;
  while (cursor !== null && cursor + delayMs(schedule, cursor, salt) < now) {
    count++;
    last = cursor;
    cursor = nextDue(schedule, cursor);
  }
  return { count, last, next: cursor };
}
function missedNominal(schedule: CalendarSchedule, first: number, now: number): CalendarMissedRange {
  if (first >= now) return { count: 0, last: first, next: first };
  if (schedule.kind === 'once') return { count: 1, last: first, next: null };
  if (schedule.kind === 'interval') {
    const step = schedule.seconds * 1000;
    const count = Math.ceil((now - first) / step);
    return { count, last: first + (count - 1) * step, next: first + count * step };
  }
  const cron = new Cron(schedule.expr, { timezone: schedule.tz, paused: true });
  let count = 0;
  let last = first;
  let cursor: number | null = first;
  while (cursor !== null && cursor < now) {
    count++;
    last = cursor;
    cursor = cron.nextRun(new Date(cursor))?.getTime() ?? null;
  }
  return { count, last, next: cursor };
}
