import type { PoFederationClient } from '@agimon-ai/po-core';

import type { CalendarEvent, CalendarOccurrence } from '../../types/calendar';
import type { CalendarStore } from '../calendarStore/type';

export interface CalendarOutboxOptions {
  run?: import('../calendarRoot/type').CalendarRun;
  store: CalendarStore;
  client: PoFederationClient;
  now?: () => number;
  /** Owner check before each retry. A missing owner cancels the event and drops the row; unknown waits. */
  ownerGone?: (event: CalendarEvent) => Promise<'missing' | 'unknown' | 'exists'>;
}
export interface CalendarOutbox {
  dispatch(this: void, event: CalendarEvent, occurrence: CalendarOccurrence): Promise<void>;
  drain(this: void): Promise<void>;
  nextRetry(this: void): Promise<number | undefined>;
}
