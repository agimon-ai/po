import type { PoSessionCommunicationEndpoint } from '@agimon-ai/po-core/hubChannel';
import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';
import type { Clock } from 'effect';

export const PO_SESSION_DELIVERY_SERVICE = 'po/session-delivery';
/** The kind of a digest row. Only `stageDigest` writes it: `deliver` and a peer's envelope are refused. */
export const SESSION_DIGEST_KIND = 'session-digest';

export type PoSessionDeliveryInboxState = 'accepted' | 'admitting' | 'admitted' | 'recovery_required' | 'revoked';
export type PoSessionDeliveryMode = 'prompt' | 'steer' | 'followUp';

export interface PoSessionDeliveryMetadata extends Readonly<Record<string, string | undefined>> {
  readonly worktreeId?: string;
  readonly fromRole?: string;
  /** Admit the prompt as a custom message, retaining the model text and separate display details. */
  readonly customType?: string;
  /** JSON-encoded custom-message details, persisted with the delivery for replay. */
  readonly customDetails?: string;
}

export interface PoSessionDeliveryRequest {
  readonly deliveryId?: string;
  readonly recipientKey: string;
  readonly kind: string;
  readonly prompt: string;
  readonly delivery?: PoSessionDeliveryMode;
  readonly metadata?: PoSessionDeliveryMetadata;
  /** Trusted caller verified this exact action. Not a peer permission or a field accepted from the wire. */
  readonly actionAuthorized?: boolean;
  /** When true, commits the outbox row without immediately publishing (caller restores access then calls reauthorize()). */
  readonly deferPublish?: boolean;
}

export interface PoSessionInboxQuery {
  readonly kind?: string;
  readonly metadata?: PoSessionDeliveryMetadata;
  readonly state?: PoSessionDeliveryInboxState;
  readonly consumed?: boolean;
}

export interface PoSessionInboxEntry {
  readonly deliveryId: string;
  readonly senderKey: string;
  readonly recipientKey: string;
  readonly kind: string;
  readonly prompt: string;
  readonly delivery: PoSessionDeliveryMode;
  readonly metadata: PoSessionDeliveryMetadata;
  readonly state: PoSessionDeliveryInboxState;
  readonly createdAt?: number;
  readonly consumed: boolean;
}

export interface PoSessionOutboxEntry {
  readonly deliveryId: string;
  readonly recipientKey: string;
  readonly kind: string;
  readonly metadata: PoSessionDeliveryMetadata;
  readonly state: 'queued' | 'acknowledged' | 'revoked';
  readonly recipientState?: PoSessionDeliveryInboxState;
  /** Historical recipient observation only. Never proof of placement or a live status. */
  readonly heldAtAdmission?: 'switch_failed' | 'switch_pending' | 'stopped' | 'paused' | 'locked' | 'queued';
}

/** An outbox row with its verbatim prompt and delivery mode for read-only replay verification. */
export interface PoSessionOutboxEnvelope extends PoSessionOutboxEntry {
  readonly prompt: string;
  readonly delivery: PoSessionDeliveryMode;
}

/** An outbox row with the time this session sent it. */
export interface PoSessionSentEntry extends PoSessionOutboxEntry {
  readonly delivery?: PoSessionDeliveryMode;
  readonly createdAt: number;
}

/** One bounded candidate page of unanswered outbound asks from the sender outbox. */
export interface PoSessionOpenAskCandidatePage {
  readonly entries: readonly PoSessionSentEntry[];
  readonly nextCursor?: string;
  readonly scanned: number;
}

/** Inbox rows folded into one message to this session itself. */
export interface PoSessionDigestRequest {
  readonly deliveryId: string;
  /** The rows the digest stands for. They are marked consumed with it. */
  readonly memberIds: readonly string[];
  /** The exact text the session reads. */
  readonly prompt: string;
  readonly metadata?: PoSessionDeliveryMetadata;
}

export interface PoSessionDeliveryService {
  readonly recipientKey: string;
  deliver(request: PoSessionDeliveryRequest): Promise<{ deliveryId: string }>;
  waitForAdmission(deliveryId: string, timeoutMs?: number): Promise<PoSessionDeliveryInboxState | undefined>;
  /** Only messages explicitly attributed to this manager session when sent, within its current roster. */
  managedMessages?(
    members: readonly string[],
    query: { search?: string; sessionId?: string; offset?: number; limit?: number },
  ): Promise<{ id: string; from: string; to: string; at: number; text: string; kind: string; requestId: string }[]>;
  inbox(query?: PoSessionInboxQuery): Promise<readonly PoSessionInboxEntry[]>;
  /** Optional host-routed peer envelope admission. Local-only consumers need no transport receiver. */
  receive?(senderKey: string, kind: string, payload: unknown): Promise<PoSessionDeliveryInboxState | undefined>;
  consume(deliveryId: string): Promise<boolean>;
  outbox(deliveryId: string): Promise<PoSessionOutboxEntry | undefined>;
  /** Read-only committed-envelope lookup for exact replay verification without reauthorizing or republishing. */
  outboxEnvelope?(deliveryId: string): Promise<PoSessionOutboxEnvelope | undefined>;
  /** What this session sent since `since` (epoch ms), oldest first, to one recipient when named. */
  sent(query: { readonly since: number; readonly recipientKey?: string }): Promise<readonly PoSessionSentEntry[]>;
  /** Bounded indexed candidate page of outbound asks without a matching reply row (consumed or unconsumed). */
  openAskCandidatePage?(query: {
    readonly kind: string;
    readonly replyKind: string;
    readonly limit?: number;
    readonly cursor?: string;
  }): Promise<PoSessionOpenAskCandidatePage>;
  /**
   * Stores a digest and marks its members consumed in one transaction, then admits it once under its own id,
   * also after a restart. A refused digest is never given up: it waits for `readmit`.
   */
  stageDigest(request: PoSessionDigestRequest): Promise<{ deliveryId: string }>;
  /** Admits again every delivery a refusal left waiting. Call when the session can take input. */
  readmit(): Promise<void>;
  /** Notes that this session engaged with a peer without sending it anything: `sent` lists the row. */
  record(entry: { readonly recipientKey: string; readonly kind: string }): Promise<void>;
  /** Recheck queued deliveries immediately after a policy change. */
  reauthorize?(): Promise<void>;
  close(): Promise<void>;
}

export type SessionDeliveryServiceOptions = {
  readonly storage: DeliveryStorage;
  readonly recipientKey: string;
  readonly communication: PoSessionCommunicationEndpoint;
  /** Host-owned relationship check applied before sends, retries, and recipient acceptance. */
  readonly authorizePeer: (peerKey: string, metadata?: PoSessionDeliveryMetadata) => boolean | Promise<boolean>;
  /** Local one-off approvals use the shared inbox, never a general-purpose peer link. */
  readonly approvedLocal?: {
    state(peer: string): 'live' | 'dormant' | undefined;
    notify(peer: string): void;
    acknowledge(
      peer: string,
      ack: {
        deliveryId: string;
        state: PoSessionDeliveryInboxState;
        heldAtAdmission?: PoSessionOutboxEntry['heldAtAdmission'];
      },
    ): void;
  };
  /** Schedule a wake after a verified local deposit, including accepted rows found on startup. */
  readonly onDormantDelivery?: (recipientKey: string, kind: string) => void;
  /**
   * `requestId` is the delivery id; the recipient runtime dedupes on it, so a restart may replay an admission.
   * A host admission refusal (`PoHeadlessPromptAdmissionError`) is retried; any other error fails the delivery at once.
   */
  readonly admitPrompt: (
    prompt: string,
    delivery: PoSessionDeliveryMode | undefined,
    requestId: string,
    metadata: PoSessionDeliveryMetadata,
    context?: { readonly senderKey: string; readonly kind: string },
  ) => Promise<void | Pick<PoSessionOutboxEntry, 'heldAtAdmission'>>;
  /**
   * Required before admitting any `SESSION_DIGEST_KIND` row: rebuilds both `prompt` and `metadata`
   * from verified, still-authorized member rows. Returning `undefined` or omitting this callback fails closed (`revoked`).
   */
  readonly rebuildDigest?: (
    digest: PoSessionInboxEntry,
    authorizedMembers: readonly PoSessionInboxEntry[],
  ) => Promise<{ readonly prompt: string; readonly metadata: PoSessionDeliveryMetadata } | undefined>;
  /** Optional observer called when a digest fails closed and is marked `'revoked'`. */
  readonly onDigestRevoked?: (deliveryId: string) => void;
  /**
   * Called once when a delivery ends in `recovery_required`: the recipient never read it. For a digest that
   * keeps being refused, called with the first member from each sender whenever its retry window runs out.
   */
  readonly onUndeliverable?: (entry: PoSessionInboxEntry, error: unknown) => void;
  /** How often and for how long a refused admission is retried. Defaults to every 5 seconds for 2 minutes. */
  readonly admissionRetry?: { readonly everyMs: number; readonly forMs: number };
  readonly clock?: Clock.Clock;
  /** Reports a failure the service absorbed to keep delivering, such as a failed background pass. */
  readonly onError: (error: unknown) => void;
};

/** Resolve at use time (`scope.resolve`): the provider rebinds with each session delivery generation. */
export const PO_SESSION_DELIVERY_CONTRACT = defineServiceContract<PoSessionDeliveryService>()('po/session-delivery', {
  scope: 'session',
  description: 'Durable per-session inbox and outbox: deliver, ask, record and read session-to-session messages.',
});

type AdmissionHold = NonNullable<PoSessionOutboxEntry['heldAtAdmission']>;
export interface InboxRow {
  held_at_admission: AdmissionHold | null;
  delivery_id: string;
  sender_key: string;
  recipient_key: string;
  kind: string;
  prompt: string;
  delivery_mode: PoSessionDeliveryMode;
  metadata_json: string;
  state: PoSessionDeliveryInboxState;
  created_at: number;
  consumed_at: number | null;
}

export interface OutboxRow {
  created_at: number;
  held_at_admission: AdmissionHold | null;
  delivery_id: string;
  recipient_key: string;
  kind: string;
  prompt: string;
  delivery_mode: PoSessionDeliveryMode;
  metadata_json: string;
  state: 'queued' | 'acknowledged' | 'revoked';
  recipient_state: PoSessionDeliveryInboxState | null;
}

type Envelope = Pick<
  InboxRow,
  'delivery_id' | 'recipient_key' | 'kind' | 'prompt' | 'delivery_mode' | 'metadata_json' | 'created_at'
> & { session_key: string };
type Incoming = Envelope & { sender_key: string };
type Cursor = Pick<InboxRow, 'created_at' | 'delivery_id'>;
type Item = { entry_seq: number; delivery_id: string };
export interface DeliveryStorage {
  recover(key: string, time: number): Promise<void>;
  approved(row: InboxRow, key: string): Promise<boolean>;
  inbox(key: string, id: string, sender?: string): Promise<InboxRow | undefined>;
  outbox(key: string, id: string, unsettled?: boolean): Promise<OutboxRow | undefined>;
  claim(
    key: string,
    id: string,
    from: PoSessionDeliveryInboxState,
    time: number,
  ): Promise<(InboxRow & { updated_at: number }) | undefined>;
  finish(
    state: PoSessionDeliveryInboxState,
    time: number,
    key: string,
    id: string,
    hold?: AdmissionHold | null,
  ): Promise<void>;
  inboxPage(
    key: string,
    state: PoSessionDeliveryInboxState,
    after: number,
    limit: number,
    cutoff?: number,
  ): Promise<(Item & { sender_key: string })[]>;
  accept(row: Incoming): Promise<void>;
  ack(
    key: string,
    id: string,
    recipient: string,
    state: PoSessionDeliveryInboxState,
    time: number,
    hold: AdmissionHold | null,
  ): Promise<boolean>;
  deposit(key: string, id: string, time: number): Promise<void>;
  revoke(key: string, id: string, recipient: string, time: number): Promise<void>;
  end(key: string): Promise<{ entry_seq: number } | undefined>;
  unsettled(key: string, after: number, end: number, limit: number): Promise<Item[]>;
  queue(row: Envelope): Promise<void>;
  messages(
    members: readonly string[],
    before: number | undefined,
  ): Promise<
    { seq: number; id: string; sender: string; recipient: string; created_at: number; metadata_json: string }[]
  >;
  history(key: string, last: Cursor | undefined, limit: number): Promise<InboxRow[]>;
  consume(key: string, id: string, time: number): Promise<boolean>;
  sent(
    key: string,
    query: { since: number; recipientKey?: string },
    last: Cursor | undefined,
    limit: number,
  ): Promise<OutboxRow[]>;
  pending(
    key: string,
    kind: string,
    cursor: { createdAt: number; deliveryId: string } | undefined,
    limit: number,
  ): Promise<OutboxRow[]>;
  replies(key: string, kind: string, ids: string[]): Promise<{ delivery_id: string }[]>;
  digest(row: Incoming, ids: readonly string[]): Promise<void>;
  record(key: string, id: string, recipient: string, kind: string, time: number): Promise<void>;
  close?(): Promise<void>;
}
