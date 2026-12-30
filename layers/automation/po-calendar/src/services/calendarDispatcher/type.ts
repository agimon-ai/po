import type { PoHubSessionService } from '@agimon-ai/po-core/hubChannel';

import type { CalendarEvent, CalendarOccurrence } from '../../types/calendar';
import type { CalendarExecutors } from '../calendarExecutor/type';
import type { CalendarLauncher } from '../calendarLauncher/type';
import type { CalendarOwnerCleanup, CalendarOwnerState } from '../calendarOwnerCleanup/type';
import type { CalendarStore } from '../calendarStore/type';
export interface CalendarDispatcherOptions {
  resolveSession?(this: void, sessionId: string): Promise<{ workspaceId: string; cwd: string } | undefined>;
  /** Recheck an assistant follow-up immediately before prompt delivery. */
  checkAssistant?: (workspaceId: string, profile: string, sessionId: string) => boolean;
  run?: import('../calendarRoot/type').CalendarRun;
  store: CalendarStore;
  outbox?: import('../calendarOutbox/type').CalendarOutbox;
  sessions: PoHubSessionService;
  executors: CalendarExecutors;
  /** How long a workflow or action fire waits for its session to mount Calendar. */
  executorWaitMs?: number;
  onError: (error: unknown) => void;
  /** Launches new sessions; defaults to plain top-level launches that never nest under a creator. */
  launcher?: CalendarLauncher;
  /** This host's id, so only events homed here can nest under their creator. */
  hostId?: () => string | undefined;
  /** Reads the authoritative owner directory before work starts. Absent means owners are never checked. */
  ownerState?: (owner: CalendarEvent['owner']) => Promise<CalendarOwnerState> | CalendarOwnerState;
  /** Cancels an event whose owner is missing. Required with `ownerState`. */
  cleanup?: Pick<CalendarOwnerCleanup, 'cancelMissing'>;
  /** Called after a result that may have changed a completion notice was saved. */
  onNotice?: () => void;
  /**
   * Releases a session Calendar created once it is idle and holds no work, retrying later. Absent means one
   * immediate idle release, which can end a child before it reports to its parent.
   */
  releaseLater?: (sessionId: string) => void;
}
export interface CalendarDispatcher {
  dispatch(event: CalendarEvent, occurrence: CalendarOccurrence): Promise<void>;
  drain(): Promise<void>;
  hasPending(): boolean;
  /** Aborts the event's running workflow or action fire, if any. */
  cancel(eventId: string): void;
  dispose(): void;
}
