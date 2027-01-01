import type { PoSessionMemberStatus } from '@agimon-ai/po-core/hubChannel';
import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';
import type {
  PoSessionDeliveryInboxState,
  PoSessionDeliveryMetadata,
  PoSessionOutboxEntry,
  PoSessionDeliveryService,
} from '@agimon-ai/po-session';

import type { CoordinatorSessionsOptions } from '../coordinatorSessions';
import type { LogbookLevel, LogbookPage, LogbookQuery } from '../logbook/type';
import type { PositionMembers } from '../positionMembers/type';

export const PO_SESSION_OPERATIONS_SERVICE = 'po/session-operations';

/** How one network send or ask ended, for `po_session.network_sent`. No text or recipient leaves the session. */
export type NetworkSendOutcome = 'delivered' | 'rate_limited' | 'out_of_scope' | 'needs_approval';
export type NetworkSendLane = 'queue' | 'urgent' | 'ask';
export interface NetworkSendObservationMeta {
  readonly lane: NetworkSendLane;
  readonly recipientBusy?: true;
}
export type ObserveNetworkSend = (
  verb: 'send' | 'ask',
  outcome: NetworkSendOutcome,
  meta?: NetworkSendObservationMeta,
) => void;

/** Host-supplied TypeScript declaration fragments for `discover()`, keyed by Effect binding. */
export interface SessionOperationsDeclarations {
  readonly listRow?: string;
  readonly sendResult?: string;
  readonly sendNote?: string;
  readonly replyResult?: string;
  readonly readResult?: string;
}

export interface PendingQuery {
  readonly direction?: 'inbound' | 'outbound';
  readonly limit?: number;
  readonly cursor?: string;
}

export interface OutboundPendingItem {
  readonly requestId: string;
  readonly to?: string;
  readonly askedAt: string;
  readonly status: 'awaiting-reply' | 'revoked';
  readonly deliveryState: 'queued' | 'acknowledged' | 'revoked';
}

export interface OutboundPendingPage {
  readonly items: readonly OutboundPendingItem[];
  readonly nextCursor?: string;
}

export interface NetworkReceipt {
  readonly deliveryId: string;
  readonly kind: 'message' | 'ask' | 'reply' | 'log';
  readonly to?: string;
  readonly state: 'queued' | 'acknowledged' | 'revoked';
  readonly recipientState?: PoSessionDeliveryInboxState;
  readonly heldAtAdmission?: PoSessionOutboxEntry['heldAtAdmission'];
}

/** Why `sessions.close` left a child running instead of releasing it. */
export type SessionCloseRefusal = 'awaiting-report' | 'has-children' | 'busy';

/** The outcome of closing one child session. `closed: false` always carries a reason. */
export interface SessionCloseResult {
  readonly sessionId: string;
  readonly closed: boolean;
  readonly reason?: SessionCloseRefusal;
}
/** Host-bound session operations. Caller identity is never accepted as input. */
export interface SessionOperations {
  /** Exact TypeScript return shapes and notes advertised in `discover()` for this host binding. */
  declarations?: SessionOperationsDeclarations;
  list(signal: AbortSignal): Promise<unknown>;
  /** Only a verified replay supplies approvalId. A one-off approval never restores a mention. */
  send(
    to: string,
    text: string,
    signal: AbortSignal,
    options?: { urgent?: boolean; approvalId?: string; once?: boolean; taskId?: number; dispatchKey?: string },
  ): Promise<unknown>;
  /** True when a plain send waits for the end of the recipient's run and an urgent one interrupts it. */
  lanes?: boolean;
  outcomeDispatch?: boolean;
  read?(sessionId: string, signal: AbortSignal): Promise<unknown>;
  /**
   * Release an idle child this session started, keeping it dormant. Throws when the target is not this session's
   * child or is not live; refuses with a reason while it owes its report, has live children, or is busy.
   */
  close?(sessionId: string, signal: AbortSignal): Promise<SessionCloseResult>;
  /** A question whose answer comes back as a reply message. Returns its `requestId`. */
  ask?(
    to: string,
    text: string,
    signal: AbortSignal,
    options?: {
      urgent?: boolean;
      legacyApproval?: boolean;
      approvalId?: string;
      once?: boolean;
      taskId?: number;
      dispatchKey?: string;
    },
  ): Promise<{ requestId: string }>;
  reply?(requestId: string, text: string, signal: AbortSignal, options?: { urgent?: boolean }): Promise<unknown>;
  /** Questions this session received (default) or sent (`direction: 'outbound'` when `outboundPending` is true). */
  pending?(signal: AbortSignal, query?: PendingQuery): Promise<unknown>;
  /** True when `pending({ direction: 'outbound', limit?, cursor? })` is backed by a durable ask ledger. */
  outboundPending?: boolean;
  /** Exact-ID lookup of one committed outbound delivery in this session's own outbox. */
  receipt?(deliveryId: string, signal: AbortSignal): Promise<NetworkReceipt | undefined>;
  /** Appends to the logbook of this session's coordinator in the hierarchy. Only `blocked` wakes it, batched. */
  /** `settled` is the host's own stop report: `network.log` only ever passes the two public levels. */
  log?(
    text: string,
    level: LogbookLevel | 'settled',
    signal: AbortSignal,
  ): Promise<{
    to: readonly string[];
    queued: boolean;
    unconfirmed?: readonly string[];
    reason?: 'nominee_unreachable' | 'seat_vacant' | 'reporting_suspended';
  }>;
  /** This session's own logbook, written by the sessions it coordinates. */
  communications?(
    query: Omit<LogbookQuery, 'unread'> & { search?: string },
    signal: AbortSignal,
  ): Promise<{ id: string; from: string; to: string; at: number; text: string; kind: string; requestId: string }[]>;
  logbook?(query: LogbookQuery, signal: AbortSignal): Promise<LogbookPage>;
  markRead?(ids: readonly string[], signal: AbortSignal): Promise<{ marked: number }>;
  /** An expired mention or a directory-only local contact, never a peer with a current route. */
  mentionApprovalTarget?(to: string): { sessionId: string; name: string; once?: true } | undefined;
  /** The person approved messaging an expired mention again. False when it is no longer expired. */
  restoreMention?(targetSessionId: string): boolean;
  /** A host fallback covered completely by the network namespace. Never Team's richer intercom. */
  fallbackToolName?: string;
}

/** One message from this session to another, for `network.send` and Team's intercom session fallback alike. */
export interface SessionMessageRequest {
  readonly delivery: PoSessionDeliveryService;
  readonly obligationKey?: string;
  /** Stable per logical message: a repeated call with the same id is one message and one charge. */
  readonly deliveryId: string;
  readonly recipient: string;
  readonly text: string;
  /** Join the recipient's running turn instead of waiting for its end. Budgeted. */
  readonly urgent?: boolean;
  readonly senderName: string;
  /** The address the recipient answers to: this session's id, or its peer reference on a linked host. */
  readonly self: string;
  /** Routing metadata of a linked recipient. */
  readonly group?: PoSessionDeliveryMetadata;
}

interface StatusPublication {
  status: PoSessionMemberStatus | null;
  persisted: boolean;
}

export interface SessionsNamespaceOptions extends CoordinatorSessionsOptions {
  sessionId: string;
  operations: SessionOperations;
  publishStatus?: (
    input: { text?: string; busy?: boolean } | undefined,
  ) => StatusPublication | Promise<StatusPublication>;
  /** Present only on hosts that keep org chart positions. */
  positions?: PositionMembers;
  observeStatusSet?: (info: { busy: boolean; hasText: boolean; cleared: boolean }) => void;
  assertAvailable(): void;
}

/** A composition (such as a cloud team) may bind its own session operations; the session root prefers them. */
export const PO_SESSION_OPERATIONS_CONTRACT = defineServiceContract<SessionOperations>()('po/session-operations', {
  scope: 'session',
  description:
    'Session operations override: start, message and log to sessions when the host composition supplies them.',
});
