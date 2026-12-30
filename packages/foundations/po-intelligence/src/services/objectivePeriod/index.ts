import type { ObjectivePeriod, ObjectiveTiming } from './type';

export type { ObjectivePeriod, ObjectiveTiming } from './type';

const DAY = 86_400_000;

/** Search by calendar date, including time zones where DST skips local midnight. */
export function objectivePeriod(timing: ObjectiveTiming, at: number): ObjectivePeriod {
  if (!timing.window) return { start: 0, end: Date.parse(timing.deadline) };
  const { timeZone, period } = timing.window;
  const formatter = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });
  const local = (instant: number) => {
    const parts = formatter.formatToParts(instant);
    const get = (type: string) => Number(parts.find((p) => p.type === type)?.value);
    return Date.UTC(get('year'), get('month') - 1, get('day'));
  };
  const boundary = (date: number) => {
    let low = date - 2 * DAY,
      high = date + 2 * DAY;
    while (low + 1 < high) {
      const mid = Math.floor((low + high) / 2);
      if (local(mid) < date) low = mid;
      else high = mid;
    }
    return high;
  };
  const date = local(at),
    day = new Date(date);
  const start =
    period === 'weekly'
      ? date - ((day.getUTCDay() + 6) % 7) * DAY
      : period === 'monthly'
        ? date - (day.getUTCDate() - 1) * DAY
        : date;
  const end =
    period === 'monthly'
      ? Date.UTC(day.getUTCFullYear(), day.getUTCMonth() + 1, 1)
      : start + (period === 'weekly' ? 7 : 1) * DAY;
  return { start: boundary(start), end: boundary(end) };
}
