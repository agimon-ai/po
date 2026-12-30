import type { PoApprovalPolicy } from '@agimon-ai/po-core/approval';
import type { LocaleTag } from '@agimon-ai/po-core/locale';

import type { CalendarEvent, CalendarOwner } from '../../types/calendar';

export interface CalendarApprovalOptions {
  readonly sessionId: string;
  readonly workspaceId: string;
  /** The person's zone, read when a call is admitted; absent when unknown. */
  personTimeZone(): string | undefined;
  personLocale?(): LocaleTag | undefined;
  translate?(key: string, fallback: string, vars?: Readonly<Record<string, string | number>>): string;
  /**
   * The event this session may change, for the before state and revision. `cross` is true only for another owner's
   * event a live coordinator reaches; the session's own and its Ask Po event are not cross.
   */
  reach(id: string): Promise<CalendarReach | undefined>;
  /** One event on another owned host through the Calendar pair, read now. Undefined when it is not reachable. */
  reachRemote?(hostId: string, id: string): Promise<CalendarEvent | undefined>;
  /** Session and workspace names this session can see, read when a prompt is described. Ids show when absent. */
  names?(): Promise<CalendarNames | undefined>;
}

/** Display names by id, for approval prompts. */
export interface CalendarNames {
  readonly sessions: Readonly<Record<string, string>>;
  readonly workspaces: Readonly<Record<string, string>>;
}

export interface CalendarReach {
  readonly event: CalendarEvent;
  readonly cross: boolean;
}

/** One policy per gated call. `tool` policies take one object, code-mode members a positional list. */
export interface CalendarApproval {
  readonly create: PoApprovalPolicy;
  readonly update: PoApprovalPolicy;
  /** Cancel, pause, resume and run-now ask only for another owner's event. */
  readonly cancel: PoApprovalPolicy;
  /** Used only by Help administration. */
  readonly delete: PoApprovalPolicy;
  readonly pause: PoApprovalPolicy;
  readonly resume: PoApprovalPolicy;
  readonly runNow: PoApprovalPolicy;
  /** Fresh trusted read for this session's own new event under Q2: the normalized draft, or undefined to ask. */
  selfCreate(draft: unknown): Promise<Record<string, unknown> | undefined>;
  /** Fresh trusted read of this session's own event under Q2: the revision fencing the write, or undefined to ask. */
  selfOperation(
    id: string,
    patch?: unknown,
  ): Promise<{ revision: number; patch?: Record<string, unknown> } | undefined>;
  readonly loopStart: PoApprovalPolicy;
  /** Another owned host: every call asks, each for its own event, revision and host. */
  readonly hostUpdate: PoApprovalPolicy;
  readonly hostAction: PoApprovalPolicy;
  readonly tool: {
    readonly schedule: PoApprovalPolicy;
    readonly update: PoApprovalPolicy;
    readonly cancel: PoApprovalPolicy;
  };
}

/**
 * What a replayed call carries from its review. `revision` is the event revision the person was shown.
 * `eventId` and `owner` are saved only for another owner's event; replay routes to that saved owner.
 */
export interface CalendarReview {
  readonly revision?: number;
  readonly eventId?: string;
  readonly owner?: CalendarOwner;
  /** Set only for an event on another owned host. Replay may send to this host and no other. */
  readonly hostId?: string;
}
