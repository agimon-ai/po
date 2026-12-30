import type { CalendarFederationOperation, PoFederationClient } from '@agimon-ai/po-core';
import type { PoHubSessionExecutionState } from '@agimon-ai/po-core/hubChannel';
import type { PoSessionStarter } from '@agimon-ai/po-core/packageApi';
import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';

import type {
  CalendarAssignment,
  CalendarEvent,
  CalendarEventInput,
  CalendarOccurrence,
  CalendarOccurrencePatch,
  CalendarOwner,
} from '../../types/calendar';
import type { CalendarRoot } from '../calendarRoot/type';
import type { CalendarScope } from '../calendarScope/type';
import type { CalendarPort, CalendarProfileGrant, CalendarStore, CalendarStoreOptions } from '../calendarStore/type';

/** Scope methods a session may call on the cloud Calendar, plus the two store reads its executor needs. */
export type CalendarCloudMethod = Exclude<keyof CalendarScope, 'owner'> | 'get' | 'getOccurrence' | 'changeScope';

export interface CalendarCloudRequest {
  owner: CalendarOwner;
  method: CalendarCloudMethod;
  args: unknown[];
  /** The calling session already validated the event's action against its own launchers. */
  actionChecked?: boolean;
  /** Supplied by the calling runtime after resolving its actual setup. */
  setupDigest?: string;
}

/** Crosses a Durable Object boundary, so a request error keeps its status as data. */
export type CalendarCloudReply =
  | { ok: true; value: unknown; audit?: import('@agimon-ai/po-core/serverPlugin').CommittedAuditMutation }
  | { ok: false; error: string; status?: 400 | 403 | 404 | 409 };

export type CalendarCloudCall = (
  request: CalendarCloudRequest,
  admittedMember?: PoSessionStarter,
) => Promise<CalendarCloudReply>;

export type CalendarWakeResult = 'claimed' | 'empty' | 'busy' | 'unavailable' | 'terminal';
/** Explicit lists are snapshots. Dispatch uses an authoritative point lookup when available. */
export interface CalendarCloudSessions {
  isLive?(sessionId: string): boolean;
  resolveSession?(sessionId: string): Promise<{ workspaceId: string; sessionId: string; name: string } | undefined>;
  resolveWorkspace?(workspaceId: string): Promise<{ id: string; name: string } | undefined>;
  wakeWorker?(sessionId: string, lane: import('../../types/calendar').CalendarJobLane): Promise<CalendarWakeResult>;
  workspaces(): readonly { id: string; name: string }[];
  /** `live` is the session object's last report: booted, or released. An evicted object may still read live. */
  sessions(): readonly { sessionId: string; workspaceId: string; name: string; live: boolean }[];
  /** `startedByOf` names the owning session; the host copies its recorded creator, never one Calendar supplies. */
  create(request: {
    workspaceId: string;
    name: string;
    startedByOf?: string;
    selection?: CalendarAssignment;
  }): Promise<{ sessionId: string }>;
  validateAssignment?(event: CalendarEventInput): Promise<void>;
  /** Boots idempotently. Central queue wake does not grant permission to run legacy effects. */
  wake(sessionId: string, workerOnly?: true): Promise<void>;
  state(sessionId: string): Promise<PoHubSessionExecutionState>;
  /** Returns once the turn starts; `settled` follows the session's own report that it ended. */
  prompt(sessionId: string, text: string): Promise<{ settled: Promise<void> }>;
  /** True when the session stopped. A busy session stays open. */
  release(sessionId: string): Promise<boolean>;
  run(sessionId: string, event: CalendarEvent, occurrence: CalendarOccurrence): Promise<CalendarOccurrencePatch>;
  cancel(sessionId: string, eventId: string): Promise<void>;
}

export interface CalendarCloudAuthorityOptions {
  database: Omit<CalendarPort, 'close'>;
  hostId: string;
  /** Every cloud session starts in this directory. */
  sessionDirectory: string;
  now?: () => number;
  arm(this: void, at: number | undefined): void | Promise<void>;
  armWorker?(this: void, at: number | undefined): void | Promise<void>;
  armRetention?(this: void, at: number | undefined): void | Promise<void>;
  client: PoFederationClient;
  sessions: CalendarCloudSessions;
  member?: (caller: import('@agimon-ai/po-core/packageApi').PoFederationCaller) => Promise<boolean>;
  onChanged?: () => void;
  /** Called strictly after a semantic event mutation commits. Errors never fail the committed write. */
  onCommitted?: CalendarStoreOptions['onCommitted'];
  onError(this: void, error: unknown): void;
}

export interface CalendarCloudAuthority {
  /** The global root, for the owning object's own Calendar API. */
  root: CalendarRoot;
  /** Binding-only entry for session objects. The caller fixed `owner` to the calling session. */
  handle: CalendarCloudCall;
  /** Hosted bindings supply the admitted profile grant separately; federation JSON cannot carry it. */
  machineCall(
    context: import('../../types/calendarApi').CalendarVerifiedWorkerContext,
    request: CalendarCloudRequest,
    profileGrant?: CalendarProfileGrant,
  ): Promise<CalendarCloudReply>;
  /** Host-only read. Never forwarded through Calendar CRUD or worker HTTP. */
  readProfileGrant: CalendarStore['readProfileGrant'];
  worker: CalendarCloudWorkerCall;
  workerLanes(context: Omit<import('../../types/calendarApi').CalendarVerifiedWorkerContext, 'securityScope'>): Promise<
    {
      context: import('../../types/calendarApi').CalendarVerifiedWorkerContext;
      lane: import('../../types/calendar').CalendarJobLane;
    }[]
  >;
  /** A C8 call from another host, for the owner its network home verified. Throws request errors with a status. */
  federated(operation: CalendarFederationOperation, owner: CalendarOwner, input: unknown): Promise<unknown>;
  alarm(): Promise<void>;
  close(): Promise<void>;
}

/** Bound by a cloud host: the Calendar root its edge mounts serve instead of refusing. */
export const CALENDAR_CLOUD_ROOT_SERVICE = defineServiceContract<CalendarRoot>()('po/calendar-cloud-root', {
  scope: 'host',
  description: 'A cloud host Calendar root the edge Calendar plugin serves instead of refusing scheduling.',
});

/** Trusted binding carries verified context separately from untrusted transport input. */
export type CalendarCloudWorkerCall = (
  context: import('../../types/calendarApi').CalendarVerifiedWorkerContext,
  request: import('../../types/calendarApi').CalendarWorkerRequest,
) => Promise<
  | import('../../types/calendarApi').CalendarWorkerReceiveReply
  | import('../../types/calendarApi').CalendarWorkerDecision
>;
