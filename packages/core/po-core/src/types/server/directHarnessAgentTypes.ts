import type { CompactionPolicy, ConversationStreamOptions, EntryMetadata } from '@agimon-ai/po-agent';
import type { PoAgentMessage, PoSessionEntry } from '@agimon-ai/po-agent/sessionFormat';
import type { Context } from '@agimon-ai/po-contract/context';
import type { Api, Message, Model, ToolResultMessage, ModelThinkingLevel, Tool, Usage } from '@earendil-works/pi-ai';
import type { Static, TSchema } from 'typebox';

import type { JsonValue } from '../../schemas/sessionProtocol';
import type { ContextUsage } from '../../services/contextUsage';

export type AgentMessage = PoAgentMessage;
export type CheckpointMessageOptions = {
  resetContext?: { compactionTokensBefore?: number; retainedMessages: readonly AgentMessage[] };
  /** Bounded, queryable labels stored on the checkpoint entry. */
  metadata?: EntryMetadata;
};
export type ThinkingLevel = ModelThinkingLevel;
export type CompactionSettings = Partial<CompactionPolicy>;
export interface Skill {
  name: string;
  description: string;
  content: string;
  filePath: string;
  disableModelInvocation?: boolean;
}
export interface AgentHarnessResources {
  skills?: Skill[];
  promptTemplates?: { name: string; description?: string; content: string }[];
}
export interface AgentHarnessToolInvocation {
  invocationId: string;
  operationId: string;
  turnId: string;
  getMemo(name: string): Promise<JsonValue | undefined>;
  setMemo(name: string, value: JsonValue | undefined): Promise<void>;
}
export type AgentHarnessTool<
  TContext extends object | undefined = object | undefined,
  TParameters extends TSchema = TSchema,
  TDetails = unknown,
> = Tool<TParameters> & {
  label?: string;
  replay?: 'safe' | 'unsafe';
  executionMode?: 'parallel' | 'sequential';
  prepareArguments?(args: unknown): Static<TParameters>;
  execute(
    callId: string,
    params: Static<TParameters>,
    update: (result: { content: ToolResultMessage['content']; details?: TDetails }) => void,
    toolContext: TContext,
    invocation: AgentHarnessToolInvocation,
    context: Context,
  ): Promise<{ content: ToolResultMessage['content']; details?: TDetails; isError?: boolean }>;
};
export type Entry = PoSessionEntry;
export interface SessionStats {
  messageCount: number;
  userMessages: number;
  assistantMessages: number;
  toolCalls: number;
  toolResults: number;
  tokens: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
  cost: number;
  usage: Usage;
  sessionId?: string;
  totalMessages?: number;
  totalCost?: number;
  /** Own lane spend, durable in-harness subagent spend, and their sum. Main lane only. */
  costBreakdown?: { own: number; agents: number; total: number };
  contextUsage?: ContextUsage;
}
export interface CompactionPreparation {
  entries: Entry[];
  messages: AgentMessage[];
  tokensBefore: number;
  retainedTail: AgentMessage[];
  firstKeptEntryId: string;
  messagesToSummarize: AgentMessage[];
  toolRecovery?: boolean;
  turnPrefixMessages: AgentMessage[];
  isSplitTurn: boolean;
  previousSummary?: string;
  fileOps: { read: Set<string>; written: Set<string>; edited: Set<string> };
  settings: { enabled: boolean; reserveTokens: number; keepRecentTokens: number };
}
export type CompactionSummarySource = 'po_autocompact' | 'pi_extension' | 'native_fallback' | 'clear' | 'unknown';

export type ManualCompactionOutcome =
  | { status: 'completed'; entryId: string }
  | { status: 'nothing_to_compact' }
  | { status: 'cancelled' }
  | { status: 'failed'; error: string };

export type CompactAdmissionResult =
  | { status: 'accepted'; taskId: string; settled: Promise<ManualCompactionOutcome> }
  | { status: 'noop'; reason: 'nothing_to_compact' };

export interface CompactResult {
  summary: string;
  tokensBefore: number;
  retainedTail: AgentMessage[];
  details?: JsonValue;
  usage?: Usage;
  model?: string;
  source?: CompactionSummarySource;
}
export interface HookMap {
  transform_context: {
    event: { messages: AgentMessage[]; systemPrompt: string };
    result: { messages?: AgentMessage[]; systemPrompt?: string } | undefined;
  };
  before_payload: { event: { model: Model<Api>; payload: unknown }; result: { payload: unknown } | undefined };
  before_tool: {
    event: { toolCallId: string; toolName: string; args: Record<string, JsonValue> };
    result: { args?: Record<string, JsonValue>; block?: { reason: string; terminate?: boolean } } | undefined;
  };
  after_tool: {
    event: {
      toolCallId: string;
      toolName: string;
      args: Record<string, JsonValue>;
      content: ToolResultMessage['content'];
      details?: JsonValue;
      isError: boolean;
      usage?: Usage;
    };
    result:
      | {
          content?: ToolResultMessage['content'];
          details?: JsonValue;
          isError?: boolean;
          usage?: Usage;
          terminate?: boolean;
        }
      | undefined;
  };
  before_compaction: {
    event: {
      reason: 'manual' | 'threshold' | 'overflow';
      preparation: CompactionPreparation;
      customInstructions?: string;
      taskId?: string;
    };
    result: { decline?: boolean; compaction?: CompactResult; source?: CompactionSummarySource } | undefined;
  };
}
export type HarnessEvent = (
  | { type: 'run_resume' | 'turn_start' | 'compaction_start' | 'navigation_start' }
  | { type: 'run_start'; runId?: string }
  | {
      type: 'run_end';
      runId?: string;
      successorActive?: boolean;
      aborted?: boolean;
      /** Single verified interactive request, absent on mixed or unproven runs. */
      personRequestId?: string;
    }
  | { type: 'message_start' | 'message_end'; message: AgentMessage; runId?: string; entryId?: string }
  | {
      type: 'message_update';
      message: import('@earendil-works/pi-ai').AssistantMessage;
      event: import('@earendil-works/pi-ai').AssistantMessageEvent;
    }
  | {
      type: 'tool_execution_start';
      toolCallId: string;
      toolName: string;
      args: Record<string, JsonValue>;
      runId?: string;
    }
  | {
      type: 'tool_execution_update';
      toolCallId: string;
      toolName: string;
      partialResult: { content: ToolResultMessage['content']; details?: JsonValue };
    }
  | {
      type: 'tool_execution_end';
      toolCallId: string;
      toolName: string;
      result: { content: ToolResultMessage['content']; details?: JsonValue };
      isError: boolean;
      /** The saved tool result entry, when one was written. */
      entryId?: string;
    }
  | { type: 'entry_appended'; entry: Entry }
  | { type: 'queue_update'; queues: { kind: string }[] }
  | {
      type: 'turn_end';
      message: import('@earendil-works/pi-ai').AssistantMessage;
      toolResults: ToolResultMessage[];
      runId?: string;
    }
  | {
      type: 'compaction_end';
      status: 'completed' | 'failed' | 'aborted';
      reason: 'manual' | 'threshold' | 'overflow';
      taskId?: string;
      entryId?: string;
      error?: Error;
      fromHook?: boolean;
      summarySource?: CompactionSummarySource;
      summaryModel?: string;
      tokensBefore?: number;
      details?: JsonValue;
    }
  | {
      type: 'navigation_end';
      status: 'completed' | 'failed' | 'aborted';
      tipId: string | null;
      fromTipId: string | null;
    }
  | { type: 'value_update'; value: 'session_name'; name: string }
  | {
      type: 'config_update';
      property: 'model';
      value: { provider: string; modelId: string };
      previous?: { provider: string; modelId: string };
    }
  | { type: 'config_update'; property: 'thinkingLevel'; value: ThinkingLevel; previous: ThinkingLevel }
  | { type: 'usage'; row: { id: string; usage: Usage } }
  | { type: 'run_suspend' | 'run_abort' | 'operation_abort' }
  | { type: 'handler_error' | 'error'; error: string }
) & { [key: string]: unknown; lane?: string; runId?: string };
export type EntryProjector = (entry: Entry) => AgentMessage[];
export interface AgentHarnessOptions<TContext extends object | undefined> {
  toolContext?: TContext | ((context: Context) => TContext | Promise<TContext>);
  /**
   * The prompt as one string, or as named parts keyed by `systemPromptSections`. A part that changes
   * is resent alone, so a toggle or a task update never copies the rest of the prompt again.
   */
  systemPrompt?:
    | string
    | ((
        toolContext: TContext,
        context: Context,
        committed?: Readonly<Record<string, string>>,
        onDispatch?: (callback: () => void) => void,
      ) => string | Readonly<Record<string, string>> | Promise<string | Readonly<Record<string, string>>>);
  /**
   * Section keys a record-returning `systemPrompt` may fill, read again on every tool or resource change. Listing a
   * key that stays empty is harmless; a key left off the list is not lost but shares one catch-all section. Sections
   * keep the order the transcript already shows and a new one follows. Defaults to one `po` section.
   */
  systemPromptSections?: readonly string[] | (() => readonly string[]);
  /**
   * Keys of a record-returning `systemPrompt` that are never committed to the transcript: they are sent as the last
   * message of each request only, so changing them never invalidates the cached prefix and leaves nothing stale behind.
   */
  isTailSection?: (key: string) => boolean;
  /** Observes section send order after transcript ordering, without changing the request. */
  onSystemPromptOrder?: (keys: readonly string[]) => void;
  streamOptions?: ConversationStreamOptions;
  toProviderMessages?: (messages: AgentMessage[], context: Context) => Message[] | Promise<Message[]>;
}

export interface DirectHarnessCompaction {
  settingsSwitch?: import('../../schemas/sessionSwitch').SessionSwitchCoordinator;
  switchCheckpoint?(attempt: string): Promise<string | undefined>;
  reserveSettingsSwitch?(id: string): import('../../services/sessionSwitch/type').SessionSwitchReservation;
  /**
   * Passive checkpoint writes: idle commits never queue; tool-boundary writers expire on callback exit.
   * `resetContext` makes the message a head marker optionally rendered as a compaction summary with `compactionTokensBefore`, followed by `retainedMessages`.
   */
  registerCheckpointBoundary?(
    callback: (boundary: {
      signal?: AbortSignal;
      appendMessage(message: AgentMessage, options?: CheckpointMessageOptions): Promise<string | undefined>;
    }) => Promise<void>,
  ): {
    appendMessage(message: AgentMessage, options?: CheckpointMessageOptions): Promise<string | undefined>;
    dispose(): void;
  };
  /** `clear` drops the context without summarizing it: the model starts fresh while the transcript stays. */
  compact(customInstructions?: string, clear?: boolean): Promise<void>;
  /** Admits a manual compaction and returns once Pi creates the task, leaving settlement owned by the session. */
  admitCompact(
    customInstructions?: string,
    options?: {
      clear?: boolean;
      commandId?: string;
      switchOperationId?: string;
      summaryAttempt?: string;
      beginSummaryCommit?: () => boolean;
      switchSignal?: AbortSignal;
    },
  ): Promise<CompactAdmissionResult>;
  /** Internal generation-owned compaction pinned to one running model-issued tool call. */
  compactActiveTool?(request: {
    readonly callId: string;
    readonly summaryAttempt: string;
    readonly instructions?: string;
    readonly signal: AbortSignal;
    readonly summarize: (boundary: {
      readonly firstKept: string;
      readonly windowEntries: readonly unknown[];
      readonly branchEdits?: ReadonlyMap<string, Record<string, unknown>> | readonly unknown[];
    }) => Promise<{ readonly summary: string; readonly summarized: number; readonly model: string }>;
  }): Promise<{ readonly entryId: string; readonly summarized: number; readonly model: string }>;
}
