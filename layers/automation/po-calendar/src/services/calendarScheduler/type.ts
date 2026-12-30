import type { CalendarEvent, CalendarOccurrence } from '../../types/calendar';
import type { CalendarStore } from '../calendarStore/type';
export interface CalendarSchedulerOptions {
  store: CalendarStore;
  dispatch: (event: CalendarEvent, occurrence: CalendarOccurrence) => Promise<void>;
  drain?: () => Promise<void>;
  hasPending?: () => boolean;
  now?: () => number;
  arm?: (at: number | undefined) => void | Promise<void>;
  nextRetry?: () => Promise<number | undefined>;
  onError: (error: unknown) => void;
}
export interface CalendarScheduler {
  start(): Promise<void>;
  resume(now?: number): Promise<void>;
  changed(): Promise<void>;
  tick(): Promise<void>;
  runNow(id: string): Promise<CalendarOccurrence>;
  stop(): void;
}
