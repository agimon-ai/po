import type { CalendarEvent, CalendarOwner } from '../../types/calendar';
import type { CalendarStore } from '../calendarStore/type';

/** `exists` includes sleeping sessions. `unknown` is any unreadable or non-local answer and never proves deletion. */
export type CalendarOwnerState = 'exists' | 'missing' | 'unknown';
export interface CalendarOwnerCleanupOptions {
  store: Pick<CalendarStore, 'list' | 'get' | 'update' | 'hostId'>;
  /** Stops a running fire of the cancelled event. */
  abort?: (eventId: string) => void;
  onError: (error: unknown) => void;
}
export interface CalendarOwnerCleanup {
  /** Cancels this host's active and paused events saved under exactly this owner. History stays. Safe to repeat. */
  ownerDeleted(owner: CalendarOwner): Promise<void>;
  /** The session record was removed for good: cancels events saved under any owner with this session id. */
  sessionDeleted(sessionId: string): Promise<void>;
  /** The workspace record is gone for good: its workspace-owned events and its sessions' events are cancelled. */
  workspaceDeleted(workspaceId: string): Promise<void>;
  /** Cancels one event whose owner was found missing, guarded by its revision and owner. */
  cancelMissing(event: CalendarEvent): Promise<void>;
  /** Waits for tracked cleanup, including work started while waiting. */
  drain(): Promise<void>;
  dispose(): Promise<void>;
}
