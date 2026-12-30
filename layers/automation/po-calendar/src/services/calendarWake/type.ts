import type { CalendarEvent } from '../../types/calendar';

/**
 * An assistant's owned events read through the authoritative path (central when it is active), never `calendar.list`.
 * `unavailable` is never an empty schedule.
 */
export type CalendarOwnedSchedule =
  | {
      status: 'ok';
      events: readonly CalendarEvent[];
      /** True while the event has a queued or running occurrence. Rejects when that cannot be read. */
      busy(eventId: string): Promise<boolean>;
    }
  | { status: 'unavailable'; reason: string };

export interface CalendarWakeProviderOptions {
  owner: { workspaceId: string; sessionId: string };
  ownedSchedule: () => Promise<CalendarOwnedSchedule>;
}
