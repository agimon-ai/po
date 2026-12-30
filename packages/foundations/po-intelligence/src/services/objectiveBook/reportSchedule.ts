import type { ObjectiveRules } from '../../schemas/objectiveRules';
import { objectivePeriod } from '../objectivePeriod';
import type { ObjectivePeriod } from '../objectivePeriod/type';

export type ReportSchedule = Pick<NonNullable<ObjectiveRules['report']>, 'every' | 'at' | 'timeZone'>;

const MINUTE = 60_000;
const DAY_MINUTES = 1_440;

/** The instant a local clock shows this time on the day that starts here, also when that day changes the clock. */
export function clockTime(dayStart: number, at: string, timeZone: string): number {
  const [hours, minutes] = at.split(':').map(Number) as [number, number];
  const wanted = hours * 60 + minutes;
  const guess = dayStart + wanted * MINUTE;
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(guess);
  const read = (type: string) => Number(parts.find((part) => part.type === type)?.value);
  const off = wanted - (read('hour') * 60 + read('minute'));
  const nearest = off > DAY_MINUTES / 2 ? off - DAY_MINUTES : off < -DAY_MINUTES / 2 ? off + DAY_MINUTES : off;
  return guess + nearest * MINUTE;
}

/** The newest closed period whose report time has come, and when the next one comes. */
export function reportDue(
  { every, at, timeZone }: ReportSchedule,
  now: number,
): { readonly period: ObjectivePeriod; readonly dueAt: number; readonly nextAt: number } {
  const periodAt = (instant: number) => objectivePeriod({ window: { period: every, timeZone } }, instant);
  const current = periodAt(now);
  const last = periodAt(current.start - 1);
  const today = clockTime(current.start, at, timeZone);
  if (now >= today) return { period: last, dueAt: today, nextAt: clockTime(current.end, at, timeZone) };
  return { period: periodAt(last.start - 1), dueAt: clockTime(last.start, at, timeZone), nextAt: today };
}
