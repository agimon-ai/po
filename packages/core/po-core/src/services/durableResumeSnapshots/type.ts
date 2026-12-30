import type { ConversationId, JsonObject } from '@agimon-ai/po-agent';
import type { Context } from '@agimon-ai/po-contract/context';

export type ResumeCounters = {
  firstEntryId: number | null;
  latestEntryId: number | null;
  firstPiEntry: { id: string; seq: number } | null;
  hasContextBoundary: boolean;
  messageCount: number;
  userMessages: number;
  assistantMessages: number;
  toolCalls: number;
  distinctToolCalls: number;
  toolResults: number;
  contextTokens: number | null;
  windowEntry?: number;
  servedWindow?: import('../contextUsage').ServedWindow | null;
  assistantTokens: number | null;
  customUsageTokens: Record<string, number | null>;
};
export type ResumeStatistics = ResumeCounters & {
  complete: boolean;
  toolCallIds: Record<string, boolean>;
  changes: { entryId: number; before: ResumeCounters & { complete: boolean }; addedToolCallIds: string[] }[];
};
type ResumeCustomValue = {
  latest: JsonObject | null;
  accepted: JsonObject | null;
  acceptedKnown: boolean;
  acceptedSchema: string | null;
};
export type ResumeCustom = ResumeCustomValue & {
  changes: { entryId: number; before: ResumeCustomValue }[];
};
export type CustomSnapshot = { available: boolean; entry?: JsonObject };
export interface ResumeSnapshots {
  statistics(
    conversationId: ConversationId,
    context: Context,
  ): Promise<(ResumeCounters & { complete: boolean }) | undefined>;
  custom(conversationId: ConversationId, customType: string, context: Context): Promise<CustomSnapshot>;
  customEntries(conversationId: ConversationId, context: Context): Promise<JsonObject[]>;
  tokens(
    conversationId: ConversationId,
    customTypes: readonly string[],
    context: Context,
  ): Promise<{ available: boolean; totalTokens?: number }>;
  /** Pure validators remain installed for writes until storage closes. Change schemaId when acceptance semantics change. */
  registerValidator(customType: string, schemaId: string, accepts: (data: unknown) => boolean): () => void;
}
