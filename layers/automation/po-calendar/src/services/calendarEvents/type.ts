import type { PoCalendarEventsService } from '../../schemas/calendarEvents';
import type { CalendarAction, CalendarCreatorSource } from '../../types/calendar';
import type { CalendarRoot } from '../calendarRoot/type';
import type { createCalendarPlanner } from '../workspaceEngine';

export interface CalendarEventsServiceOptions {
  root: Pick<CalendarRoot, 'forOwner'> & { calendarPlanner?: ReturnType<typeof createCalendarPlanner> };
  /** The session this service is provided in. Plugin events are owned here or by its workspace. */
  owner: { workspaceId: string; sessionId: string };
  /** The session's launcher check, so plugin events with actions can be saved at either level. */
  validateAction: (action: CalendarAction) => Promise<void>;
  /** The session as creator of the events it writes, even at workspace level. */
  creator?: CalendarCreatorSource;
}
export interface CalendarEventsService extends PoCalendarEventsService {
  /** Writers handed out earlier refuse every call after this. */
  dispose(): void;
}
