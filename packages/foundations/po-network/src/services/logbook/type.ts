import type { PoSessionPeerDescription } from '@agimon-ai/po-core/hubChannel';
import type { PoSessionDeliveryMetadata, PoSessionDeliveryService, PoSessionInboxEntry } from '@agimon-ai/po-session';

export type LogbookLevel = 'info' | 'blocked';

export interface LogbookQuery {
  /** Only entries not yet marked read. */
  readonly unread?: boolean;
  /** Only entries from this session. */
  readonly sessionId?: string;
  readonly offset?: number;
  readonly limit?: number;
}

export interface LogbookEntry {
  readonly id: string;
  /** The writing session's id, attached by the host, never by the writer. */
  readonly from: string;
  /** The writer's session name when it wrote the entry. */
  readonly name?: string;
  readonly level: LogbookLevel;
  readonly text: string;
  /** ISO 8601 time the writer logged it. */
  readonly at?: string;
  readonly read: boolean;
}

export interface LogbookPage {
  /** Newest first. */
  readonly entries: readonly LogbookEntry[];
  /** Matching entries across every page. */
  readonly total: number;
  readonly nextOffset?: number;
}

export interface LogbookWakeOptions {
  /** How long stop reports and blocked entries gather before one wake. */
  readonly delayMs: number;
  readonly delivery: Pick<PoSessionDeliveryService, 'inbox' | 'consume' | 'sent' | 'stageDigest'>;
  readonly sessionId: string;
  /** What the host knows right now of a session this one coordinates. */
  readonly peer: (sessionId: string) => Pick<PoSessionPeerDescription, 'phase' | 'awaitingInput'> | undefined;
  /** Strictly authorizes each unread logbook entry as a current subordinate before formatting or staging. */
  readonly authorized: (entry: PoSessionInboxEntry) => boolean | Promise<boolean>;
  /** How the chat shows the wake. */
  readonly metadata: (prompt: string, deliveryId: string) => PoSessionDeliveryMetadata;
  readonly onError: (error: unknown) => void;
}

export interface StopReportOptions {
  /** How long the session must stay stopped before it reports. */
  readonly delayMs: number;
  readonly activity: () => Promise<{ readonly isIdle: boolean; readonly hasPendingMessages: boolean }>;
  /** True while background work the session awaits is still going. */
  readonly holding: () => boolean;
  readonly report: () => Promise<void>;
  readonly onError: (error: unknown) => void;
}

/** One message a digest folded, in the details shape the chat reads, so it shows as its sender's own message. */
export interface InboxDigestMessage {
  readonly kind: 'send' | 'ask' | 'reply';
  readonly deliveryId: string;
  readonly senderKey: string;
  readonly requestId?: string;
  readonly replyAction: 'network.send' | 'network.reply' | 'none';
  /** `sessionId` is the authenticated sender, never a value the message claims. */
  readonly from: { readonly name: string; readonly role: 'session'; readonly sessionId: string };
  readonly message: string;
}

export interface InboxDigestOptions {
  /** How long arriving messages gather before one digest. */
  readonly delayMs: number;
  readonly delivery: Pick<PoSessionDeliveryService, 'inbox' | 'consume' | 'stageDigest' | 'readmit'>;
  readonly sessionId: string;
  /** False while a run is going: its messages wait for the run to end, so they arrive as one digest. */
  readonly idle: () => Promise<boolean>;
  /** Whether a waiting message's sender may still message this session. */
  readonly authorized: (entry: PoSessionInboxEntry) => boolean | Promise<boolean>;
  /** Receiver-verified shared group names for a sender, formatted into each digest line. */
  readonly peerGroups?: (senderKey: string) => readonly string[];
  /** Optional observer for bounded digest lifecycle transitions (never per-tick polls). */
  readonly onEvent?: (event: 'digest_resumed' | 'digest_staged' | 'digest_revoked') => void;
  /** How the chat shows the digest: each folded message on its own. */
  readonly metadata: (
    prompt: string,
    deliveryId: string,
    messages: readonly InboxDigestMessage[],
  ) => PoSessionDeliveryMetadata;
  readonly onError: (error: unknown) => void;
}
