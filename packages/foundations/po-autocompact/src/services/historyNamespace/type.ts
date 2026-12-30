import type { HistorySource } from '@agimon-ai/po-session/historyQuery';

/** The session reads the history namespace needs; absent members mean the host has no indexed history yet. */
export type HistorySessionReads = Partial<Omit<HistorySource, 'signal'>> & { readonly conversationId?: string };

export interface HistoryNamespaceOptions {
  /** The owning session's ID; runs of any other session are refused. */
  readonly sessionId: string;
  /** Live session reads, resolved at each call. */
  readonly session: () => HistorySessionReads;
  /** False once the registration was disposed. */
  readonly available: () => boolean;
}
