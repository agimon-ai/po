import type { t as translate } from '@agimon-ai/po-core/web';

export interface CalendarFields {
  title: string;
  prompt: string;
  /** Prompt (default) or Workflow for new events. */
  executionKind?: 'Prompt' | 'Workflow';
  /** Repository workflow key when executionKind is Workflow. */
  workflowKey?: string;
  kind: string;
  date: string;
  time: string;
  seconds: string;
  /** Random delay in seconds; absent means 0. */
  delay?: string;
  expr: string;
  tz: string;
  targetKind: string;
  targetId: string;
}
export interface CalendarEditor {
  fields: CalendarFields;
  owner: string;
  execution?: string;
  assignment?: string;
  busy: boolean;
  error?: string;
  choices: { id: string; name: string }[];
  set(field: keyof CalendarFields, value: string): void;
  save(): void;
  close(): void;
}

export const CRON_PRESETS = [
  { label: 'Daily 09:00', expr: '0 9 * * *' },
  { label: 'Weekdays 09:00', expr: '0 9 * * 1-5' },
  { label: 'Weekly Mon 09:00', expr: '0 9 * * 1' },
  { label: 'Every hour', expr: '0 * * * *' },
] as const;

export const INTERVAL_PRESETS = [
  { label: '5m', seconds: '300' },
  { label: '15m', seconds: '900' },
  { label: '30m', seconds: '1800' },
  { label: '1h', seconds: '3600' },
] as const;

/** UTC first (engines often omit it), then every IANA zone the runtime knows, keeping an unlisted current value. */
export function timeZones(current: string): string[] {
  const zones = [...new Set(['UTC', ...Intl.supportedValuesOf('timeZone')])];
  return current && !zones.includes(current) ? [current, ...zones] : zones;
}
const WEEKDAY_SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;

function parseWeekday(token: string): number | undefined {
  if (/^[0-7]$/.test(token)) return Number(token) % 7;
  const idx = WEEKDAY_SHORT.findIndex((name) => name.toLowerCase() === token.toLowerCase());
  return idx >= 0 ? idx : undefined;
}

function formatClock(hour: number, minute: number): string {
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}

/** Human-readable preview for a 5-field cron expression in the event editor. */
export function describeCronExpression(expr: string, locale: string, t: typeof translate): string {
  const trimmed = expr.trim();
  if (!trimmed) return t('calendar.cron.enter', 'Enter a 5-field cron expression (min hour day month weekday).');
  const parts = trimmed.split(/\s+/);
  if (parts.length !== 5) return t('calendar.cron.fields', 'Use 5 fields: minute hour day month weekday.');
  const [min, hour, dom, mon, dow] = parts as [string, string, string, string, string];

  const everyMin = /^\*\/(\d+)$/.exec(min);
  if (everyMin && hour === '*' && dom === '*' && mon === '*' && dow === '*') {
    const n = Number(everyMin[1]);
    if (n > 0)
      return n === 1
        ? t('calendar.cron.minute', 'Every minute.')
        : t('calendar.cron.minutes', 'Every {count} minutes.', { count: new Intl.NumberFormat(locale).format(n) });
  }
  const everyHour = /^\*\/(\d+)$/.exec(hour);
  if (/^\d{1,2}$/.test(min) && everyHour && dom === '*' && mon === '*' && dow === '*') {
    const m = Number(min);
    const n = Number(everyHour[1]);
    if (m <= 59 && n > 0) {
      return n === 1
        ? t('calendar.cron.hourAt', 'Every hour at :{minute}.', { minute: String(m).padStart(2, '0') })
        : t('calendar.cron.hoursAt', 'Every {count} hours at :{minute}.', {
            count: new Intl.NumberFormat(locale).format(n),
            minute: String(m).padStart(2, '0'),
          });
    }
  }
  if (/^\d{1,2}$/.test(min) && hour === '*' && dom === '*' && mon === '*' && dow === '*') {
    const m = Number(min);
    if (m <= 59)
      return m === 0
        ? t('calendar.cron.hour', 'Every hour on the hour.')
        : t('calendar.cron.hourAt', 'Every hour at :{minute}.', { minute: String(m).padStart(2, '0') });
  }

  if (/^\d{1,2}$/.test(min) && /^\d{1,2}$/.test(hour) && mon === '*') {
    const m = Number(min);
    const h = Number(hour);
    if (m <= 59 && h <= 23) {
      const clock = formatClock(h, m);
      if (dom === '*' && dow === '*') return t('calendar.cron.dayAt', 'Every day at {time}.', { time: clock });
      if (dom === '*' && /^(1-5|mon-fri)$/i.test(dow))
        return t('calendar.cron.weekdayAt', 'Every weekday at {time}.', { time: clock });
      if (dom === '*' && /^(0,6|6,0|sat,sun|sun,sat|6-7|0-6)$/i.test(dow) && dow !== '0-6') {
        return t('calendar.cron.weekendAt', 'Every weekend at {time}.', { time: clock });
      }
      if (dom === '*') {
        const single = parseWeekday(dow);
        if (single !== undefined)
          return t('calendar.cron.weekdaysAt', 'Every {days} at {time}.', {
            days: new Intl.DateTimeFormat(locale, { weekday: 'long', timeZone: 'UTC' }).format(
              Date.UTC(2026, 10, 1 + single),
            ),
            time: clock,
          });
        const list = dow.split(',').map(parseWeekday);
        if (list.length > 1 && list.every((d): d is number => d !== undefined)) {
          return t('calendar.cron.weekdaysAt', 'Every {days} at {time}.', {
            days: list
              .map((d) =>
                new Intl.DateTimeFormat(locale, { weekday: 'short', timeZone: 'UTC' }).format(
                  Date.UTC(2026, 10, 1 + d),
                ),
              )
              .join(', '),
            time: clock,
          });
        }
      }
      if (/^\d{1,2}$/.test(dom) && dow === '*') {
        const dayNum = Number(dom);
        if (dayNum >= 1 && dayNum <= 31)
          return t('calendar.cron.monthAt', 'Monthly on day {day} at {time}.', {
            day: new Intl.NumberFormat(locale).format(dayNum),
            time: clock,
          });
      }
    }
  }

  return t('calendar.cron.custom', 'Custom cron schedule (minute hour day month weekday).');
}

/** Friendly interval description for valid values, or empty string when out of range. */
export function describeIntervalSeconds(value: string | number, locale: string, t: typeof translate): string {
  const n = typeof value === 'number' ? value : Number(String(value).trim());
  if (!Number.isInteger(n) || n < 30 || n > 3600) return '';
  if (n % 3600 === 0) {
    const hours = n / 3600;
    return hours === 1
      ? t('calendar.interval.hour', 'Every hour')
      : t('calendar.interval.hours', 'Every {count} hours', { count: new Intl.NumberFormat(locale).format(hours) });
  }
  if (n % 60 === 0) {
    const mins = n / 60;
    return mins === 1
      ? t('calendar.interval.minute', 'Every minute')
      : t('calendar.interval.minutes', 'Every {count} minutes', { count: new Intl.NumberFormat(locale).format(mins) });
  }
  return t('calendar.interval.seconds', 'Every {count} seconds', { count: new Intl.NumberFormat(locale).format(n) });
}
