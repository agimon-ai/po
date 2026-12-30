import type { dashboardCopy, DashboardLocale } from '../locale.js';

// Also embedded in the standalone browser script. Keep this formatter self-contained.
export function pageInfo(
  locale: DashboardLocale,
  copy: (typeof dashboardCopy)[DashboardLocale],
  offset: number,
  count: number,
  bounds: { startTime: string; endTime: string },
) {
  const range = count ? String(offset + 1) + '–' + String(offset + count) : copy.zeroReturned;
  const day = new Intl.DateTimeFormat(locale === 'en' ? 'en-GB' : locale, {
    timeZone: 'UTC',
    day: 'numeric',
    month: 'short',
  });
  function stamp(value: string) {
    const date = new Date(value);
    return day.format(date) + ' ' + date.toISOString().slice(11, 16);
  }
  return {
    status: range + ' · ' + (offset ? copy.paused : copy.live),
    window: stamp(bounds.startTime) + copy.to + stamp(bounds.endTime) + ' UTC',
  };
}
