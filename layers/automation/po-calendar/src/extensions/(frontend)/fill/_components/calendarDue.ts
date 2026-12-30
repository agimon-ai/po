import type { CalendarListView } from '../../../../types/calendarApi';

/** When an event next runs: the projected time first, then the stored one. */
export function calendarDueAt(event: CalendarListView['events'][number]): number {
  return event.projectedDueAt ?? event.nextDueAt ?? event.updatedAt;
}

/** Today's events show their time alone; later ones lead with the weekday. */
export function calendarDueLabel(at: number, today: string, locale: string): string {
  const date = new Date(at);
  const time = date.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' });
  return date.toDateString() === today ? time : `${date.toLocaleDateString(locale, { weekday: 'short' })} ${time}`;
}
