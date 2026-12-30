import type { PoApi } from '@agimon-ai/po-core/packageApi';
import type { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';
import type { Effect, Scope, Clock } from 'effect';

import type { CalendarAction, CalendarEvent, CalendarEventInput, CalendarOwner } from '../../types/calendar';
import type { CalendarExecutors } from '../calendarExecutor/type';
import type { CalendarHostPair } from '../calendarHostPair/type';
import type { CalendarNotices } from '../calendarNotice/type';
import type { makeCalendarAlarm } from '../calendarScheduler';
import type { CalendarScope } from '../calendarScope/type';
import type { CalendarStore } from '../calendarStore/type';
import type { CalendarOwnedSchedule } from '../calendarWake/type';
export interface CalendarOwnerOptions {
  selection?: () => import('../../types/calendar').CalendarAssignment;
  /** The target session's actual admitted profile provider readiness. */
  ready?: () => Promise<void>;
  /** Trusted creator of events this owner writes (a live session). Omits the host id. */
  creator?: import('../../types/calendar').CalendarCreatorSource;
  /** Live applied identity, not configuration re-read from disk. */
  setup?: () => Promise<import('../calendarSetup/type').CalendarSetupResult>;
  signal?: AbortSignal;
  /** Session scopes pass their launcher check so events with actions can be saved. */
  validateAction?: (action: CalendarAction) => Promise<void>;
  /** Optional trusted audit trail reporter for committed semantic mutations in this owner scope. */
  auditTrail?: import('../calendarAudit/type').CalendarAuditRecorder;
  /** Admitted invocation used for structured post-commit audit logging. */
  invocation?: Pick<typeof PoInvocation.Service, 'runExit'>;
}
export interface CalendarRoot {
  scope: CalendarScope;
  api: PoApi;
  /**
   * A session or workspace was deleted for good: cancels its active and paused events, keeping history. Close and
   * release must not call this. Repeats are safe. The hub's lifecycle channel calls both after a permanent delete.
   */
  ownerDeleted?(owner: CalendarOwner): Promise<void>;
  workspaceDeleted?(workspaceId: string): Promise<void>;
  /** Called by the hub's lifecycle channel after a session's permanent removal succeeded. Never on close or release. */
  sessionDeleted?(sessionId: string): Promise<void>;
  /** Sessions register here so workflow and action fires run inside their target session. */
  executors: CalendarExecutors;
  /** Completion notices on the Node host. Absent where a run is never launched (edge). */
  notices?: CalendarNotices;
  store: Pick<CalendarStore, 'get' | 'getOccurrence'>;
  forOwner(owner: CalendarOwner, options?: CalendarOwnerOptions): CalendarRoot;
  /** Resolve the inventory scope of a live host-appointed coordinator. */
  /** True only while the host's live session view carries the trusted assistant marker for this exact session and workspace. */
  isTrustedAssistantSession?(session: { sessionId: string; workspaceId: string }): boolean;
  /** This owner's exact events with open-occurrence reads, through the authoritative path. Never `calendar.list`. */
  ownedSchedule?(): Promise<CalendarOwnedSchedule>;
  coordinationOwner?(session: { sessionId: string; workspaceId: string }): CalendarOwner | undefined;
  /**
   * One event a live coordinator may change, read through the same visibility rule as its catalogue, with the scope of
   * the event's saved owner. Undefined when the role is gone, the event is out of reach, or it lives on another host.
   */
  coordinated?(
    session: { sessionId: string; workspaceId: string },
    eventId: string,
  ): Promise<{ event: CalendarEvent; scope: CalendarScope } | undefined>;
  /** Owned-host Calendar pair. Refuses everything until the host binds its ports. */
  hostPair?: CalendarHostPair;
  /** This host's network id, read at call time. */
  hostId?(): string | undefined;
  /** Inventory scope for administration: this host's principal level. */
  administrationOwner?(): CalendarOwner;
  /** Unique live trusted assistant for this workspace and applied profile. */
  assistantSession?(workspaceId: string, profile: string): string;
  saveFollowUps?(
    prompts: readonly (CalendarEvent | CalendarEventInput)[],
    sessionId: string,
    checkCaller: () => void,
  ): Promise<CalendarEvent[]>;
  /** One event on this host that the administration owner may see, with its saved owner's scope; else undefined. */
  administered?(
    eventId: string,
  ): Promise<{ event: CalendarEvent; scope: CalendarScope; deleteCancelled(): Promise<void> } | undefined>;
  /** The owning scope of the one event `sessionId` was opened to change through Ask Po, else undefined. */
  changeScope(sessionId: string, eventId: string): Promise<CalendarScope | undefined>;
}

export const CALENDAR_ROOT_SERVICE = defineServiceContract<CalendarRoot>()('po/calendar-root', {
  scope: 'host',
  description: 'The host Calendar root that sessions and workspaces read their owned Calendar scope from.',
});

export type CalendarRun = <A, E>(program: Effect.Effect<A, E>, signal?: AbortSignal) => Promise<A>;
export interface CalendarRootTiming {
  readonly clock: Clock.Clock;
  readonly alarm: Effect.Success<typeof makeCalendarAlarm>;
  readonly noticeAlarm: Effect.Success<typeof makeCalendarAlarm>;
  readonly invocation: typeof PoInvocation.Service;
}
/** A built Calendar root: `start` runs once the root is mounted, `dispose` releases what it opened. */
export interface CalendarRootHandle {
  readonly background?: Effect.Effect<void, never, Scope.Scope>;
  readonly value: CalendarRoot;
  start(): Promise<void>;
  dispose(): Promise<void>;
}
