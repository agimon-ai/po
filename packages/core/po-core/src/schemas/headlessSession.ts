import type { EntryMetadata } from '@agimon-ai/po-agent';
import type { McpTool as Tool } from '@agimon-ai/po-contract/mcpTypes';
import type { PoThinkingLevel as ThinkingLevel } from '@agimon-ai/po-provider';
import type { Static, TSchema } from 'typebox';

import type { PoApprovalPolicy, PoApprovalPrompt } from './approval';
import type { PoClientMetadata } from './clientMetadata';
import type { PoCodemodeEffect, PoOutputDescriptor } from './codemode';
import type { PoHeadlessCondition } from './headlessCondition';
import type { PoHeadlessSelection, PoHeadlessToolResult } from './headlessContent';
import type {
  PoActiveToolCompactionRequest,
  PoActiveToolCompactionResult,
  PoEntryWriteOptions,
  PoHeadlessCapability,
  PoHeadlessHistoryReads,
  PoHeadlessInformationalMessage,
  PoMcpSkillAccess,
} from './headlessHistory';
export type {
  PoActiveToolCompactionRequest,
  PoActiveToolCompactionResult,
  PoCodemodeLink,
  PoHeadlessCapability,
  PoMcpSkillAccess,
  PoSkillRelation,
} from './headlessHistory';
import type { PoHeadlessModelMetadata } from './headlessModelMetadata';
import type { PoVoiceAdmissionReceipt, PoVoicePromptRequest } from './headlessVoice';
import type { PoHubMediaRegistration, PoSessionContext } from './hubChannel';
import type { PoNotificationRequest } from './notification';
import type { PoServiceContract } from './serverScope';

/** Point-in-time evidence, not a claim of placement or a current hold. */
export type InputHoldAtAdmission = 'switch_failed' | 'switch_pending' | 'stopped' | 'paused' | 'locked' | 'queued';

export interface PoHeadlessClientRequest {
  kind: 'confirm' | 'select' | 'input';
  purpose?: 'feedback';
  title: string;
  message?: string;
  /** `icon` is a bounded image `data:` URL, as in a profile identity; a client may draw it beside the label. */
  options?: readonly { label: string; description?: string; icon?: string; value: string }[];
  initialValue?: string;
  multiline?: boolean;
  /** Set only by po-approval: a `select` of Approve/Deny the app draws as an approval card. */
  approval?: PoApprovalPrompt;
}

export interface PoHeadlessClient {
  /**
   * Operator-facing surface only: the body is flattened to one line and capped at 4096 characters
   * by schemas/notification.ts:73-83, and the model never sees it. Use session.admitPrompt to
   * reach the model.
   */
  notify(request: PoNotificationRequest): void | Promise<void>;
  request(request: PoHeadlessClientRequest, signal?: AbortSignal): Promise<unknown>;
  /** Only the currently visible feedback question, never an approval or queued request. */
  pendingFeedback?():
    | {
        id: string;
        kind: 'select' | 'input';
        title: string;
        message?: string;
        labels?: string[];
      }
    | undefined;
  /** Returns false for stale ids, queued requests and approvals. */
  answerFeedback?(id: string, value: string): boolean;
  /** Only the visible approval at the head of the dialog queue. */
  pendingApproval?(): PoApprovalPrompt | undefined;
  /** Refuses stale, queued, expired and duplicate answers. Voice cannot answer a human approval. */
  answerApproval?(id: string, decision: 'approved' | 'denied', channel: 'voice' | 'app'): boolean;
  /** Ignored once the session has closed, so a package can clear its status while it unwinds. */
  setStatus(source: string, text: string | undefined): void;
  appendComposerText?(text: string): void;
}

export interface PoHeadlessModelSettings {
  model?: { provider: string; id: string };
  thinkingLevel: ThinkingLevel;
}

export type {
  PoVoiceAdmissionReceipt,
  PoVoicePlacement,
  PoVoiceSettlement,
  PoVoicePromptRequest,
} from './headlessVoice';

export interface PoHeadlessSession extends PoHeadlessHistoryReads {
  /** Resolves at admission, not placement or settlement. */
  admitVoicePrompt?(request: PoVoicePromptRequest): Promise<PoVoiceAdmissionReceipt>;
  readonly settingsSwitch?: import('./sessionSwitch').SessionSwitchCoordinator;
  /** Lifecycle surface for plugins: hold state, compaction permits, idle scheduling, pre-dispose hooks. Optional while hosts adopt it. */
  readonly lifecycle?: import('./headlessLifecycle').PoHeadlessLifecycle;
  bindSwitchCompaction?(): () => void;
  /** Initial recovery reached session_start. Remains true across package replacement in this session. */
  readonly started?: boolean;
  /** Live host close intent, set synchronously before interruption. Absent for a person's stop or remove. */
  readonly closeReason?: 'released' | 'host_shutdown';
  readModelSettings?(): Promise<PoHeadlessModelSettings>;
  setFastMode?(enabled: boolean): Promise<void>;
  setModelSettings?(settings: Partial<PoHeadlessModelSettings>): Promise<void>;
  /** Query durable history on demand; hosts do not retain the entire transcript. */
  entries(query?: {
    type?: 'custom' | 'message' | 'compaction';
    customType?: string;
    limit?: number;
  }): readonly Record<string, unknown>[] | Promise<readonly Record<string, unknown>[]>;
  /** Stream matching history newest first. Stop iteration to stop storage reads. */
  entriesNewestFirst(query?: {
    type?: 'custom' | 'message' | 'compaction';
    customType?: string;
    limit?: number;
  }): AsyncIterable<Record<string, unknown>>;
  /** Write-maintained latest metadata. Missing legacy coverage stays unavailable, with no history fallback. */
  customSnapshot?(
    customType: string,
    validator?: { schemaId: string; accepts: (data: unknown) => boolean },
  ): Promise<{ available: boolean; entry?: Record<string, unknown> }>;
  /** Branch assistant tokens plus requested custom-entry usage, unavailable when historical measurements are incomplete. */
  tokenSnapshot?(customTypes?: readonly string[]): Promise<{ available: boolean; totalTokens?: number }>;
  /** `metadata` stores bounded, queryable labels (see `normalizeEntryMetadata`) on the entry. */
  appendCustomEntry(type: string, data: unknown, options?: PoEntryWriteOptions): Promise<void>;
  /** Capture at enqueue time to pin delayed custom writes across navigation. */
  readonly conversationId?: string;
  /** Return the entry ID for this conversation and request. A different type, payload or metadata conflicts. */
  appendCustomEntryOnce?(
    type: string,
    data: unknown,
    requestId: string,
    conversationId?: string,
    options?: PoEntryWriteOptions,
  ): Promise<string>;
  /** Append a displayable informational message to history and model context, without admitting input or starting a turn. */
  appendMessage?(message: PoHeadlessInformationalMessage): Promise<string | void>;
  /** Bind while live. Reuse the same ID to retry a custom steer message. Resolves at durable admission. */
  bindCompletion?(): (
    message: Pick<PoHeadlessInformationalMessage, 'type' | 'text' | 'display' | 'details'>,
    requestId: string,
  ) => Promise<void>;
  /** Persist one informational message by request ID without starting a turn. Refuses while the lane cannot append safely. */
  appendMessageOnce?(message: PoHeadlessInformationalMessage, requestId: string): Promise<string>;
  /** Advisory recovery snapshot, not a placement guarantee. Admission still checks the current binding. */
  readonly admissionReady?: boolean;
  readonly admissionSignal?: AbortSignal;
  /** Asynchronous initial notification if ready, then after recovery. Never wait inside startup. */
  onAdmissionReady?(listener: () => void): () => void;
  /**
   * Admit one custom message without awaiting its turn, using environmental input policy.
   * Defaults to followUp. Reusing requestId deduplicates normal Durable admission retries;
   * locked-agent appends and deferred operator admission do not provide that guarantee.
   * The receipt's settled resolves when the run that consumed the message ends; a locked agent
   * resolves it at once. Hosts without tracking return nothing. `nextTurn` starts no turn: the message is
   * written just before the next prompt this session admits, and its receipt settles at once.
   */
  admitMessage?(
    message: PoHeadlessInformationalMessage,
    delivery?: 'steer' | 'followUp' | 'nextTurn',
    requestId?: string,
    placementGuard?: string,
  ): Promise<{ requestId: string; settled: Promise<void>; heldAtAdmission?: InputHoldAtAdmission } | void>;
  /** A live, synchronous authority check for persisted peer inputs, including after reopen. */
  registerInputAuthority?(owner: string, check: (proof: string) => boolean): () => void;
  /**
   * Register a checkpoint flush before the next tool-turn request. Idle writes return undefined instead of queueing when busy.
   * `resetContext` starts native context at the message, optionally rendered as a compaction summary with `compactionTokensBefore`, followed by `retainedMessages`.
   */
  registerCheckpointBoundary?(
    callback: (boundary: {
      signal?: AbortSignal;
      appendMessage(
        message: PoHeadlessInformationalMessage,
        options?: {
          resetContext?: { compactionTokensBefore?: number; retainedMessages: readonly Record<string, unknown>[] };
          metadata?: EntryMetadata;
        },
      ): Promise<string | undefined>;
    }) => Promise<void>,
  ): {
    appendMessage(
      message: PoHeadlessInformationalMessage,
      options?: {
        resetContext?: { compactionTokensBefore?: number; retainedMessages: readonly Record<string, unknown>[] };
        metadata?: EntryMetadata;
      },
    ): Promise<string | undefined>;
    dispose(): void;
  };
  /** Detached canonical model context before package transformations, with context edits applied and no system message. */
  contextMessages?(): Promise<readonly Record<string, unknown>[]>;
  /** The latest measured assistant usage and the selected model's context window. */
  contextUsage?(): Promise<
    { tokens: number | null; contextWindow: number; contextWindowSource?: 'runtime' | 'registered' } | undefined
  >;
  /** Label a durable entry without admitting input or starting a turn. */
  setLabel?(entryId: string, label: string | undefined): Promise<void>;
  /**
   * Delivers operator input through prompt preflight and awaits its turn.
   * Environmental input uses admitPrompt with origin omitted instead.
   * An idle agent is woken; busy delivery uses Durable steering or follow-up.
   */
  prompt(text: string, delivery?: 'prompt' | 'steer' | 'followUp'): Promise<void>;
  /**
   * Admits input without awaiting its turn. Environmental input omits origin and never
   * changes the operator queue. Operator origin uses prompt preflight, including voice
   * capture; 'interrupt' cancels the active run and admits operator input while preserving
   * retained queued work. Environmental callers may reuse requestId when retrying the same input.
   */
  admitPrompt?(
    text: string,
    delivery?: 'prompt' | 'steer' | 'followUp' | 'interrupt',
    origin?: 'operator',
    requestId?: string,
    placementGuard?: string,
    options?: PoEntryWriteOptions,
  ): Promise<void>;
  /** Stops the current run. With expectedOperationId, a different or finished operation is left alone. */
  abort(expectedOperationId?: string): Promise<void>;
  compact(instructions?: string): Promise<void>;
  /** Internal active-tool compaction pinned to one running tool call in the active generation. */
  compactActiveTool?(request: PoActiveToolCompactionRequest): Promise<PoActiveToolCompactionResult>;
  /** operationId names the current run, absent while idle or settling. */
  activity(): Promise<{ hasPendingMessages: boolean; isIdle: boolean; operationId?: string }>;
  /** Renames the durable session and publishes the updated title to presentation clients. */
  setName?(name: string): Promise<void>;
  /** The current branch's newest entry, for a child that starts from this session's history. */
  forkSource?(): Promise<{
    kind: 'fork';
    entryId?: string;
  }>;
}

/** A stateless auxiliary request. These tools are private to this request, never registered on the agent. */
export interface PoHeadlessToolCompletionRequest {
  /** Fast computer use supplies its own prompt, transcript and screen, independent of the main turn. */
  purpose?: 'fast-computer-use';
  /** Single Goal journal receipt, instead of a second auxiliary usage entry. */
  goalCheck?: { readonly goalId: string; readonly conversationId: string };
  systemPrompt: string;
  input: string;
  maxTokens: number;
  /** Reasoning for this request only. Unset preserves the no-reasoning default. */
  thinkingLevel?: ThinkingLevel;
  cacheRetention?: 'none' | 'short' | 'long';
  signal?: AbortSignal;
  /** Record auxiliary token usage in this session, including rejected results. */
  recordUsage?: boolean;
  tools: readonly Pick<PoHeadlessTool, 'name' | 'description' | 'parameters'>[];
  /** Default: four images. Story frames: eight images. Steps: a small picture of each of 40 steps and the screen now.
   * Story frames and steps allow 24 MiB total. */
  imageBudget?: 'default' | 'story-frames' | 'steps';
  /** Base64 PNG, JPEG or WebP after the text input, at most 5 MiB each. A caption comes right before its image. */
  images?: readonly { data: string; mimeType: string; caption?: string }[];
  /** Opaque correlation ID forwarded to auxiliary usage telemetry. */
  correlationId?: string;
  /**
   * Continue an append-only conversation, so the provider serves everything before this input from its cache. The host
   * keeps the messages in memory. `turns` is how many answers the caller got under this ID: 0 starts it over. Any
   * other number must match what the host holds, or the call fails with the code CONVERSATION_LOST and nothing is
   * sent. A failed or aborted request adds nothing.
   */
  conversation?: { readonly id: string; readonly turns: number };
}

export interface PoHeadlessToolCompletionResult {
  /** Settle only this provider response. Repeated calls observe the first outcome. */
  settleGoalUsage?(discarded: boolean): Promise<void>;
  toolCalls: readonly { id: string; name: string; arguments: unknown }[];
  usage: { totalTokens: number };
}

export type { PoHeadlessModelMetadata } from './headlessModelMetadata';

/** Host policy retained by a supervised tool sequence after its original call returns. */
export interface PoHeadlessToolContinuation {
  admit(request: {
    toolCallId: string;
    toolName: string;
    args: Record<string, unknown>;
    signal?: AbortSignal;
  }): Promise<Record<string, unknown>>;
  finalize(request: {
    toolCallId: string;
    toolName: string;
    args: Record<string, unknown>;
    result: PoHeadlessToolResult;
    signal?: AbortSignal;
  }): Promise<PoHeadlessToolResult>;
}

export interface PoHeadlessExecutionContext {
  /** Runtime identity of the delegated lane executing this operation, never tool arguments. */
  readonly currentChildRun?: () => Readonly<{ parentSessionId: string; runId: string; agent: string }> | undefined;
  /** Present only on an admitted tool invocation. Retained callbacks recheck current host policy. */
  readonly toolContinuation?: PoHeadlessToolContinuation;
  readonly cwd: string;
  /** The checkout the session runs in, distinct from the tool execution directory. */
  readonly repoRoot: string;
  /** Profile/config root (workspace root on member checkouts); falls back to repoRoot when absent. */
  readonly configRoot?: string;
  /** Admitted host/session home directory captured before profile environment overrides. */
  readonly configHomeDirectory?: string;
  /** Allowlisted pre-profile environment locator (`PO_HOME` only); never carries stripped parent variables. */
  readonly configEnvironment?: Readonly<{ readonly PO_HOME?: string; readonly PO_ENVIRONMENT?: string }>;
  readonly sessionId: string;
  /**
   * Present on a routed hook's context. Returns a service its package declared in a root `inject` list at this
   * level, which is the package's grant. Throws for a contract the package did not declare.
   */
  service?<T>(contract: PoServiceContract<T>): T;
  /** Who invoked the tool: the session's own agent, or a subagent borrowing it. Absent when the host cannot tell. */
  readonly caller?: 'main' | 'child';
  /** Only stamped by the in-memory fork adapter, never taken from invocation input. */
  readonly forkReadonly?: true;
  /**
   * Host-stamped only, through `codemodeToolContext` from `@agimon-ai/po-core/toolOutput`, never taken from tool
   * arguments. Absent means a direct model call. Controls output trimming only; never use for authorization,
   * permissions, or approval decisions.
   */
  readonly invocation?: { readonly surface: 'codemode' };
  readonly allowedMembers?: Readonly<Record<string, readonly string[]>>;
  /** Tool names active for the calling agent when narrowed below the session surface (for example, a subagent). */
  readonly callerToolNames?: readonly string[];
  /** Present even for an empty grant. These calls must use the bounded child runner. */
  readonly restrictedTools?: readonly string[];
  readonly childCwd?: string;
  readonly childEnvironment?: Readonly<Record<string, string | undefined>>;
  readonly verifyChildOperation?: (name: string) => Promise<boolean>;
  readonly childAllows?: (name: string) => boolean;
  /** Whether the calling subagent's ceiling admits this effect. Absent means no effect ceiling. */
  readonly childAllowsEffect?: (effect: PoCodemodeEffect) => boolean;
  /** Whether the calling subagent may call this declarative code-mode member, such as `design.componentVisual`. */
  readonly childAllowsMember?: (fullName: string) => boolean;
  /** Live re-check of `childAllowsMember` against the parent session right before the member runs. */
  readonly verifyChildMember?: (fullName: string) => Promise<boolean>;
  /** Set by the host only when replaying a saved human-approved tool call. */
  readonly approvedCall?: { readonly approvalId: string; readonly strictArgs?: boolean };
  /** The device that sent this command, when it came from a connected client. Self-reported, never authorization. */
  readonly clientMetadata?: PoClientMetadata;
  /** Host-issued registration for this command only. */
  readonly mediaRegistration?: PoHubMediaRegistration;
  /** The session's baseline context, when its host knows its workspace. */
  readonly sessionContext?: PoSessionContext;
  /** Host-owned presence, also supplied when the session has no workspace context. */
  readonly interaction?: 'interactive' | 'unattended';
  /**
   * Reads the authoritative durable trusted assistant marker for approval admission and context-cost policy,
   * not presence. Returning `true` routes `ask` approvals to `'unattended'` handling, so it MUST ONLY return
   * `true` for person-designated trusted assistant sessions.
   */
  readonly isTrustedAssistantSession?: () => Promise<boolean>;
  /** This session's assistant marker changed. Read the current designation rather than trusting frame data. */
  readonly onTrustedAssistantChanged?: (listener: () => void) => () => void;
  /** Immutable session configuration. Packages must not read or mutate process.env. */
  readonly environment: Readonly<Record<string, string | undefined>>;
  /** Applied, host-owned setup only. Local revision fences changes; it is not a portable identity. */
  readRuntimeSetup?(): {
    readonly revision: number;
    readonly selection: {
      readonly profile: string | null;
      readonly preset: string;
      readonly domains: readonly string[];
      readonly activeLayers: readonly string[];
      readonly modes: readonly string[];
    };
    readonly packages: readonly { packageName: string; contentRevision: string | null }[];
    readonly capabilities: readonly (
      | Pick<PoHeadlessCapability, 'source' | 'name' | 'kind'>
      | {
          source: string;
          name: string;
          kind: 'namespace';
          declarations: string;
        }
    )[];
    readonly persona: string | null;
  };
  readonly client: PoHeadlessClient;
  readonly session: PoHeadlessSession;
  readonly model?: PoHeadlessModelMetadata;
  /** Lookup in this session's catalog, including physical models named by finalized messages. */
  readonly getModel?: (provider: string, id: string) => PoHeadlessModelMetadata | undefined;
  /** Detached credential-free authenticated chat catalog, read after refreshing provider availability. */
  readonly getAvailableModels?: () => Promise<
    readonly {
      readonly provider: string;
      readonly id: string;
      readonly maxTokens?: number;
      /** Input kinds the model accepts. Absent when the host does not report them. */
      readonly input?: readonly ('text' | 'image')[];
    }[]
  >;
  /**
   * Optional per-read dispatch hook supplied when rendering a `requestTail` context resource for a model request.
   * Invoked at most once only when that exact rendered request is actually dispatched (`onPayload` / bridge handoff).
   * Absent on apply, preview, and switch reads, so callers never consume state outside a real request dispatch.
   */
  readonly onRequestDispatch?: (callback: () => void) => void;
  /** Operation cancellation, supplied only for an active invocation. */
  readonly signal?: AbortSignal;
  readonly textCompletion?: {
    /** Current billing identity from trusted provider configuration only. Auth availability is not proof. */
    resolveBillingSource?(provider: string, model: string): string | undefined;
    available(reference: string): boolean;
    /** A lower-priced authenticated text model on the same provider and endpoint, if known. */
    economicalSummaryModel?(provider: string, id: string): string | undefined;
    /** Tool-less conversation summary through the host's guarded session provider. */
    summarize?(
      reference: string,
      request: {
        messages: readonly Record<string, unknown>[];
        protocol?: string;
        steering?: string;
        userFocus?: string;
        previousSummary?: string;
        /** Require room for a complete response before starting each incremental checkpoint. */
        incremental?: boolean;
        thinkingLevel?: ThinkingLevel;
        signal?: AbortSignal;
      },
    ): Promise<string>;
    complete(
      reference: string,
      request: {
        systemPrompt: string;
        input: string;
        maxTokens: number;
        cacheRetention?: 'none' | 'short' | 'long';
        signal?: AbortSignal;
        /** Record auxiliary usage and reject truncated text rather than returning partial output. */
        recordUsage?: boolean;
      },
    ): Promise<string>;
  };
  readonly toolCompletion?: {
    complete(reference: string, request: PoHeadlessToolCompletionRequest): Promise<PoHeadlessToolCompletionResult>;
  };
  readonly selection: PoHeadlessSelection;
  /** Present only while an authenticated remote MCP tool is running. */
  readonly mcpSkills?: PoMcpSkillAccess;
  shutdown(): void;
}
export type { PoHeadlessCondition } from './headlessCondition';
export interface PoHeadlessToolRestriction {
  when?: PoHeadlessCondition;
  /** Optional capability ceiling. An empty list disables every tool. */
  allowedTools?: readonly string[];
  /**
   * Narrow exclusions without disabling unrelated tools. Exclude a tool your package owns, or a
   * specific foreign tool the mode exists to withdraw. Never enumerate an allowlist here.
   */
  excludedTools?: readonly string[];
  /** Restrict the local agent surface without withdrawing separately declared MCP tools. */
  localOnly?: true;
  /** Why a tool excluded by this restriction is withdrawn. Defaults to `'restricted'`. */
  reason?: 'restricted' | 'superseded';
  /** Optional effect ceiling. A tool or member whose resolved effect is not listed is withdrawn. */
  effects?: readonly PoCodemodeEffect[];
}

export interface PoHeadlessTool<TParameters extends TSchema = TSchema> {
  when?: PoHeadlessCondition;
  name: string;
  label?: string;
  description: string;
  /** Stable provider declaration when the local description also lists live discovery results. */
  providerDescription?: string;
  parameters: TParameters;
  annotations?: Tool['annotations'];
  outputSchema?: Tool['outputSchema'];
  /** What the tool may mutate outside its run. Defaults to `'read'` when `annotations.readOnlyHint` is true. */
  effect?: PoCodemodeEffect;
  /** Structured output path arguments, used by temp-boundary policies such as Plan mode. */
  outputs?: readonly PoOutputDescriptor[];
  /** Remote presentation only. Component tool access must be explicitly opted into. */
  _meta?: Tool['_meta'] & {
    ui?: { resourceUri?: string; visibility?: ('model' | 'app')[] };
  };
  promptSnippet?: string;
  promptGuidelines?: readonly string[];
  /** Owners of matching guideline text supplied through this tool, e.g. a namespace or member. */
  promptGuidelineContributions?: readonly { readonly source: string; readonly name: string; readonly text: string }[];
  executionMode?: 'parallel' | 'serial';
  /**
   * Keeps the tool from subagents, which otherwise borrow the parent's tools. Set it when the tool needs
   * the person to answer, since nobody can answer a subagent, or when it acts for the main agent itself.
   */
  mainAgentOnly?: boolean;
  /** Asks the person before each call; see PoApprovalPolicy for who can answer. */
  approval?: PoApprovalPolicy;
  execute(
    toolCallId: string,
    parameters: Static<TParameters>,
    signal: AbortSignal | undefined,
    onUpdate: ((result: PoHeadlessToolResult) => void) | undefined,
    context: PoHeadlessExecutionContext,
  ): Promise<PoHeadlessToolResult>;
}
