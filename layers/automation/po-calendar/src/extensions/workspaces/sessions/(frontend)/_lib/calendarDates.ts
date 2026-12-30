import type { t as translate } from '@agimon-ai/po-core/web';

/** Resolve wall-clock input in its declared IANA zone, rejecting nonexistent DST times. */
export function calendarInstant(date: string, time: string, tz: string, t: typeof translate): number {
  const wanted = new Date(`${date}T${time}:00Z`).getTime();
  if (!Number.isFinite(wanted)) throw new Error(t('calendar.validation.dateTime', 'Choose a valid date and time.'));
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
    const wall = new Date(format.format(new Date(instant)).replace(' ', 'T') + 'Z').getTime();
    const delta = wanted - wall;
    if (delta === 0) return instant;
    instant += delta;
  }
  throw new Error(
    t('calendar.validation.nonexistentTime', 'This time does not exist in that timezone. Choose another time.'),
  );
}

/** Calendar days follow the device timezone, including daylight saving boundaries. */
export function calendarDayRange(week: number, day: number) {
  const from = new Date(week);
  from.setDate(from.getDate() + day);
  const to = new Date(from);
  to.setDate(to.getDate() + 1);
  return { from: from.getTime(), to: to.getTime() };
}

/** Every event's next run from now, inside the list API's 62-day window. */
export function calendarUpcomingRange(now: number) {
  return { from: now, to: now + 60 * 86_400_000 };
}

export type CalendarPageMode = 'month' | 'week' | 'agenda';

/** The local day starts a Monday-first month or week grid shows, and the range that lists them. */
export function calendarGrid(mode: 'month' | 'week', anchor: number) {
  const month = new Date(anchor).getMonth();
  const day = new Date(anchor);
  day.setHours(0, 0, 0, 0);
  if (mode === 'month') day.setDate(1);
  day.setDate(day.getDate() - ((day.getDay() + 6) % 7));
  const days: number[] = [];
  do {
    days.push(day.getTime());
    day.setDate(day.getDate() + 1);
  } while (mode === 'month' ? day.getMonth() === month || day.getDay() !== 1 : days.length < 7);
  return { days, from: days[0]!, to: day.getTime() };
}

/** The anchor `offset` months or weeks away; 0 is now. */
export function calendarShift(mode: 'month' | 'week', anchor: number, offset: number, now: number) {
  if (offset === 0) return now;
  const day = new Date(anchor);
  if (mode === 'month') day.setMonth(day.getMonth() + offset, 1);
  else day.setDate(day.getDate() + offset * 7);
  return day.getTime();
}
