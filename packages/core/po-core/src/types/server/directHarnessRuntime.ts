import type { PoContextContributionsService } from '../../schemas/contextContributions';
import type { InputHoldAtAdmission, PoVoiceAdmissionReceipt } from '../../schemas/headlessSession';
import type { HumanActor, HumanIdentity } from '../../schemas/humanIdentity';
import type { JsonValue } from '../../schemas/sessionProtocol';
import type { OrdinaryReceipt, PromptReceiptRequest } from '../../services/durableQueue';
import type { OperatorAdmissionOptions } from './operatorAdmission';
export type { OperatorAdmissionOptions } from './operatorAdmission';
export type { JsonValue } from '../../schemas/sessionProtocol';
import type {
  Harness,
  Conversation,
  ConversationId,
  Session,
  Storage,
  QueueMode,
  Cursor,
  EntryMetadata,
  EntryQuery,
  EntryRecord,
  Page,
} from '@agimon-ai/po-agent';
import type { FileSystem } from '@agimon-ai/po-agent/env';
import type { Context } from '@agimon-ai/po-contract/context';

import type { PoClientMetadata } from '../../schemas/clientMetadata';
import type { PoHubMediaRegistration } from '../../schemas/hubChannel';
import type {
  SessionDeliveryLookupRequest,
  SessionDeliveryLookupResponse,
  SessionDeliverySubmitRequest,
  SessionDeliverySubmitResponse,
} from '../../schemas/protocolSessionDeliveryContract';
import type { CustomSnapshot, ResumeCounters } from '../../services/durableResumeSnapshots/type';
import type { DirectHarnessLifecycle } from './directHarnessQueue';
export type { DirectHarnessQueuedInput, DirectHarnessLifecycle, DirectHarnessPendingSteer } from './directHarnessQueue';
import type { DirectHarnessHistoryReads } from './directHarnessHistory';
export type { HistoryScanPage, HistoryScanQuery } from './directHarnessHistory';
import type {
  AgentMessage,
  DirectHarnessCompaction,
  ThinkingLevel,
  CompactionSettings,
  AgentHarnessResources,
  AgentHarnessTool,
  Entry,
  SessionStats,
  HookMap,
  HarnessEvent,
  EntryProjector,
  AgentHarnessOptions,
} from './directHarnessAgentTypes';
import type { DirectHarnessDurableOperations } from './durableSessionOperations';
export type {
  AgentMessage,
  CheckpointMessageOptions,
  ThinkingLevel,
  CompactionSettings,
  Skill,
  AgentHarnessResources,
  AgentHarnessToolInvocation,
  AgentHarnessTool,
  Entry,
  SessionStats,
  CompactionPreparation,
  CompactionSummarySource,
  ManualCompactionOutcome,
  CompactAdmissionResult,
  CompactResult,
  HookMap,
  HarnessEvent,
  EntryProjector,
  AgentHarnessOptions,
} from './directHarnessAgentTypes';
import type {
  Api,
  CredentialStore,
  ImageContent,
  Model,
  Models,
  MutableModels,
  Provider,
  RetryPolicy,
  Usage,
} from '@earendil-works/pi-ai';

import type { PoPlatform } from '../../schemas/platform';

/** The opaque frame shape consumed by the existing server compatibility facade. */
export type DirectHarnessFrame = Record<string, unknown>;

export type DirectHarnessModel = Model<Api> | { provider: string; id: string };

export interface DirectHarnessModelBoundary {
  phase: 'turn' | 'request';
  model?: Model<Api>;
  prompt?: AgentMessage[];
  resources: AgentHarnessResources;
}

export interface DirectHarnessRuntimeOptions<TContext extends object | undefined = object | undefined> {
  assistantParticipation?: DirectHarnessRuntime['assistantParticipation'];
  canDispatchAssistantInput?: (id: string) => Promise<boolean>;
  onAssistantInputsHeld?: (ids: readonly string[]) => Promise<void>;
  resolveHumanIdentity?: (actor: HumanActor) => Promise<HumanIdentity | undefined>;
  /** A verified person's typed message was admitted, before any run takes it. Observes only; speech has its own receipts. */
  onPersonInput?: (input: { readonly text: string; readonly requestId: string; readonly hostOwner: boolean }) => void;
  /** Supplies request-only instructions after admitting the generation's placed inputs. Rechecks the version before sending. */
  operationModelPrompt?: (
    actors: readonly HumanActor[],
    context: Context,
    expectedVersion?: number,
  ) => Promise<{ content: string; version: number }>;
  /** Stable session identity. The stored identity is authoritative when omitted. */
  sessionId?: string;
  /** Reopen this stored session only; never create it. */
  resume?: boolean;
  /** Working directory used by the execution env and newly-created sessions. */
  cwd: string;
  /** Host capabilities: the tools' execution env at `cwd` and the agent session storage. */
  platform: PoPlatform;
  /** Stable lane identity. Defaults to `main`. */
  lane?: string;
  /** Stable host identity exposed to the parent orchestrator. */
  harnessId?: string;
  sessionName?: string;

  /** Injecting a Session is supported for tests and hosts that already own storage. */
  session?: Session;
  /** Storage the caller owns and closes; replaces `platform.sessions`. */
  durableStorage?: Storage;
  /** Parent identity recorded on newly-created sessions. */
  parentSessionId?: string;

  /** Public pi-ai model/provider/credential registries. */
  models?: Models | MutableModels;
  providers?: readonly Provider[];
  credentials?: CredentialStore;
  model?: DirectHarnessModel;

  /** Public AgentHarness tools and resources are explicit, replaceable inputs. */
  tools?: AgentHarnessTool<TContext>[];
  resources?: AgentHarnessResources;
  toolContext?: AgentHarnessOptions<TContext>['toolContext'];
  systemPrompt?: AgentHarnessOptions<TContext>['systemPrompt'];
  unstablePromptSnapshot?: PoContextContributionsService['unstablePromptSnapshot'];
  systemPromptSections?: AgentHarnessOptions<TContext>['systemPromptSections'];
  isTailSection?: AgentHarnessOptions<TContext>['isTailSection'];
  onSystemPromptOrder?: AgentHarnessOptions<TContext>['onSystemPromptOrder'];
  streamOptions?: AgentHarnessOptions<TContext>['streamOptions'];
  retry?: RetryPolicy;
  compaction?: CompactionSettings;
  thinkingLevel?: ThinkingLevel;
  /** Creation-time inherited intent. Persisted child state wins on reopen; requests remain Codex-only. */
  initialFastMode?: boolean;
  /** Creation-time lock. Persisted lock state wins on reopen. */
  initialAgentLocked?: boolean;
  activeToolNames?: string[];
  steeringMode?: QueueMode;
  followUpMode?: QueueMode;
  toolExecution?: 'sequential' | 'parallel';
  toProviderMessages?: AgentHarnessOptions<TContext>['toProviderMessages'];
  entryProjectors?: Record<string, EntryProjector>;
  /** Payload-free observation of deliberate full-history reads, including child lanes. */
  onFullHistoryRead?: (sessionId: string, entryCount: number) => void;
  onStatsScan?: (
    sessionId: string,
    entryCount: number,
    pageCount: number,
    durationMs: number,
    outcome: 'success' | 'error',
  ) => void;
  /** One payload-free summary per extension-update queue drain or overload. Bytes estimate scalar storage only. */
  onQueueDiagnostics?: (diagnostics: {
    queue: 'extension_updates' | 'conversation_events';
    outcome: 'drained' | 'overloaded';
    depth: number;
    max_depth: number;
    estimated_bytes: number;
    max_estimated_bytes: number;
    duration_ms: number;
  }) => void;
  /** Optional ceiling for queued extension deliveries before aborting the overloaded turn. */
  maxExtensionQueueDepth?: number;
  /** Optional byte ceiling for queued extension deliveries before aborting the overloaded turn. */
  maxExtensionQueueBytes?: number;
  context?: Context;
  /** Bind the launch context of a host-owned provider identity for the lifetime of this lane. */
  bindProviderSession?: (
    sessionId: string,
    files: FileSystem,
    requestToken: object,
  ) => (() => Promise<void>) | undefined;
  /** Provider bridge lifecycle signals: Stop aborted a run, or a new turn started (plan P4.4). */
  providerLifecycle?: { abortRun(sessionId: string): void; turnStart(sessionId: string): void };
  /** One host generation owns preparation, never an individual HTTP request. */
  awaitContextReady?: (signal?: AbortSignal) => Promise<void>;
  /** Synchronous admission check at the public Models dispatch boundary, before auth/provider work starts. */
  guardModelRequest?: (request?: unknown) => void;
  /** Capture a generation revision, not an authorization grant. */
  bindDispatch?: () => { verify(): void; authorize(): Promise<void>; onSend(): void };
  onModelOutcome?: import('../../services/modelDispatch/type').ModelDispatchOptions['onModelOutcome'];
  beforeModelRequest?: (boundary: DirectHarnessModelBoundary, context: Context) => void | Promise<void>;
  /** Active AgentHarness execution-hook bridges. */
  hasContextTransform?: () => boolean;
  transformContext?: (
    event: HookMap['transform_context']['event'],
    context: Context,
  ) => HookMap['transform_context']['result'] | Promise<HookMap['transform_context']['result']>;
  observePayload?: (event: import('./providerRequest').ProviderRequestObservation) => void | Promise<void>;
  beforePayload?: (
    event: HookMap['before_payload']['event'],
    context: Context,
  ) => HookMap['before_payload']['result'] | Promise<HookMap['before_payload']['result']>;
  beforeTool?: (
    event: HookMap['before_tool']['event'],
    context: Context,
  ) => HookMap['before_tool']['result'] | Promise<HookMap['before_tool']['result']>;
  afterTool?: (
    event: HookMap['after_tool']['event'],
    context: Context,
  ) => HookMap['after_tool']['result'] | Promise<HookMap['after_tool']['result']>;
  beforeCompaction?: (
    event: HookMap['before_compaction']['event'],
    context: Context,
  ) => HookMap['before_compaction']['result'] | Promise<HookMap['before_compaction']['result']>;
  /** Active package commands advertised through the compatibility protocol. */
  listCommands?: () => readonly { name: string; description: string }[];
  /** Returns false when the text is not an active package command, preserving normal prompt handling. `clientMetadata` names the sending device. */
  dispatchCommand?: DirectHarnessRuntime['dispatchCommand'];
}

/** A further lane on an open runtime's Harness, such as a subagent's: its own conversation, tools, prompt and hooks. */
export type DirectHarnessLaneOptions<TContext extends object | undefined = object | undefined> = Omit<
  DirectHarnessRuntimeOptions<TContext>,
  | 'platform'
  | 'resume'
  | 'lane'
  | 'session'
  | 'durableStorage'
  | 'parentSessionId'
  | 'models'
  | 'providers'
  | 'credentials'
  | 'initialFastMode'
  | 'initialAgentLocked'
  | 'retry'
  | 'compaction'
  | 'steeringMode'
  | 'followUpMode'
  | 'toolExecution'
  | 'streamOptions'
  | 'assistantParticipation'
  | 'canDispatchAssistantInput'
  | 'onAssistantInputsHeld'
  | 'bindProviderSession'
> & { sessionId: string };

export interface DirectHarnessEventListener {
  (event: HarnessEvent, context: Context): void | Promise<void>;
}
type Revisions = Record<string, number>;
/** Direct, same-process AgentHarness runtime owned by one session host. */
export interface DirectHarnessRuntime<TContext extends object | undefined = object | undefined>
  extends DirectHarnessDurableOperations, DirectHarnessHistoryReads, DirectHarnessCompaction {
  confirmQueued?(id: string, displayedRevisions: Record<string, number>): Promise<void>;
  readonly sessionId: string;
  readonly laneName: string;
  readonly harnessId: string;
  /** Raw Durable handles, for transaction-owning adapters only; see `DirectHarnessDurableOperations`. */
  readonly session: Session;
  readonly harness: Harness;
  readonly lane: Conversation;
  readonly exited: Promise<number>;
  readonly storageQuarantined: boolean;
  onPresentationFrame(listener: (frame: DirectHarnessFrame) => void): () => void;
  onEvent(listener: DirectHarnessEventListener): () => void;
  stop(): void;
  /** Runs a synchronous host teardown only if durable idle state survives the admission fence. */
  runIfIdle(action: () => void): Promise<boolean>;
  readState(): Promise<Record<string, unknown>>;
  readLifecycle(): Promise<DirectHarnessLifecycle>;
  showSettlementHook?: (name: string) => () => void;
  /** Restore the host copy of terminating calls and receive its durable write-through (plan P4). Main lane only. */
  bindHostTerminatingCalls?(
    bind: (restored: readonly string[], save: (ids: readonly string[]) => void) => void,
  ): Promise<void>;
  enqueueAutomatic(
    text: string,
    images?: ImageContent[],
    actor?: HumanActor,
    displayedRevisions?: Revisions,
  ): Promise<{ id: string }>;
  submitArbitrated?(
    request: SessionDeliveryLookupRequest & { message: string; payloadDigest: string; targetOperationId?: string },
    actorKey: string,
    actor: HumanActor,
    validate: () => Promise<void>,
  ): Promise<SessionDeliverySubmitResponse>;
  submitDelivery?(
    request: SessionDeliverySubmitRequest,
    actorKey: string,
    actor?: HumanActor,
  ): Promise<SessionDeliverySubmitResponse>;
  lookupPromptReceipt?(clientRequestId: string, actorKey: string): Promise<OrdinaryReceipt | undefined>;
  lookupDeliveryReceipt?(
    request: SessionDeliveryLookupRequest,
    actorKey: string,
  ): Promise<SessionDeliveryLookupResponse>;
  assistantParticipation?(): Promise<'on' | 'pending-off' | 'off'>;
  /** Park native inbox entries before snapshotting the IDs fenced by a participation change. */
  parkAssistantInputs?(): Promise<readonly string[]>;
  ownsQueued?(actor: HumanActor, id: string): Promise<boolean>;
  ownsOperation?(actor: HumanActor, id: string): Promise<boolean>;
  placedDeliveryEntry?(receiptId: string): Promise<string | undefined>;
  removeQueued(id: string): Promise<'removed' | 'in_flight' | 'already_consumed' | 'not_found'>;
  promoteQueued(
    id: string,
    operationId?: string,
    displayedRevisions?: Revisions,
  ): Promise<'promoted' | 'in_flight' | 'target_changed' | 'not_found'>;
  resumeQueue(actor?: HumanActor): Promise<void>;
  /** Reconcile once under exclusive startup ownership without arming Stop release or driving work. */
  recoverAdmission?(): Promise<void>;
  /** Reconciles persisted cancellation intent before the host resumes an interrupted native drive. */
  recover(): Promise<void>;
  readEntries(): Promise<{ entries: Entry[]; leafId: string | null }>;
  /** Inclusive numeric-sequence suffix, oldest first, with the same projection and parents as readEntries. */
  readEntriesFrom(seq: number): Promise<{ entries: Entry[]; leafId: string | null }>;
  /** Fork-aware keyset scan of the active conversation, for bounded transcript pages. */
  scanEntries(
    query: Omit<EntryQuery, 'conversationId'>,
    limit: number,
    cursor: Cursor | undefined,
    context: Context,
  ): Promise<Page<EntryRecord, Cursor>>;
  /** Profile identity entries of the active conversation, from its identity history document. */
  readIdentities(
    context: Context,
  ): Promise<{ readonly items: readonly { seq: number; data: JsonValue }[] } | undefined>;
  /** Detached canonical context, before package hooks, with unchanged custom metadata restored and no system message. */
  getContextMessages(): Promise<AgentMessage[]>;
  listCommands(): readonly { name: string; description: string }[];
  /** Dispatches a registered command without admitting a model turn. */
  dispatchCommand(
    text: string,
    clientMetadata?: PoClientMetadata,
    mediaRegistration?: PoHubMediaRegistration,
  ): Promise<boolean>;
  setFastMode(enabled: boolean): Promise<void>;
  /** True while local agent turns are blocked. Remote MCP operations still run. */
  agentLocked(): boolean;
  /** Persists the lock; locking aborts a running local agent turn. */
  setAgentLock(locked: boolean): Promise<void>;
  setModel(model: { provider: string; id: string }): Promise<void>;
  availableModels(): Promise<readonly Model<Api>[]>;
  /** Shares the harness dispatch guards with host-owned auxiliary model requests. */
  completeModel?: Models['complete'];
  availableThinkingLevels(): Promise<ThinkingLevel[]>;
  setThinkingLevel(level: ThinkingLevel): Promise<void>;
  setSteeringMode(mode: QueueMode): Promise<void>;
  setFollowUpMode(mode: QueueMode): Promise<void>;
  navigateTree(targetId: string | null, options?: Record<string, unknown>): Promise<{ cancelled: boolean }>;
  clearQueue(): Promise<{ steering: never[]; followUp: never[] }>;
  /** Complete counters only. Legacy or incomplete write-time coverage rejects as unavailable. */
  getSessionStats(): Promise<SessionStats>;
  getContextUsage(): Promise<SessionStats['contextUsage']>;
  readResumeStatistics(): Promise<(ResumeCounters & { complete: boolean }) | undefined>;
  readCustomSnapshots(): Promise<Record<string, JsonValue>[]>;
  tokenSnapshot(customTypes?: readonly string[]): Promise<{ available: boolean; totalTokens?: number }>;
  /** Register a stable, pure validation policy before this type's future writes. Never reconstructs history. */
  customSnapshot(
    customType: string,
    validator?: { schemaId: string; accepts: (data: unknown) => boolean },
  ): Promise<CustomSnapshot>;
  /** Exclusive durable accounting, without treating absent provider measurements as zero. */
  getSessionUsage?(): Promise<import('../../schemas/hubChannel').PoHubSessionUsage>;
  replaceTools(tools: AgentHarnessTool<TContext>[]): Promise<void>;
  replaceResources(resources: AgentHarnessResources): Promise<void>;
  readResources(): Promise<AgentHarnessResources>;
  /** UI configuration only: waits for the whole tool batch, or runs when idle. Resolves with the completed callback result. Tool bodies must not await this API. */
  runAtToolBoundary<T>(callback: () => Promise<T>): Promise<T>;
  /** Runs one non-agent operation while idle. Waiting is opt-in and does not guarantee ordering. `abort()` signals the operation. */
  runExternalOperation<T>(
    operation: (signal: AbortSignal) => Promise<T>,
    options?: { signal?: AbortSignal; waitMs?: number },
  ): Promise<T>;
  /**
   * Records a message without waking the agent.
   *
   * The lane defers the write while an operation runs, so a message appended
   * mid-turn lands after the turn's tool results rather than between a tool
   * call and its result, which providers reject on replay. With a request ID,
   * the write instead commits once on an idle lane or refuses without queueing.
   */
  appendMessage(message: AgentMessage, requestId?: string, options?: { metadata?: EntryMetadata }): Promise<string>;
  /** Names an entry in the session tree. */
  setLabel(targetId: string, label: string | undefined): Promise<void>;
  recordUsage(usage: Usage, options?: { entryId?: string; details?: JsonValue }): Promise<string>;
  submitPrompt(
    text: string,
    images?: ImageContent[],
    streamingBehavior?: 'steer' | 'followUp',
    /** The sending device, passed to a slash command the text dispatches. */
    clientMetadata?: PoClientMetadata,
    actor?: HumanActor,
    displayedRevisions?: Revisions,
    mediaRegistration?: PoHubMediaRegistration,
    options?: OperatorAdmissionOptions,
    ordinary?: PromptReceiptRequest,
  ): Promise<{
    ordinaryReceipt?: OrdinaryReceipt;
    receipt?: PoVoiceAdmissionReceipt;
    settled: Promise<void>;
    handledCommand?: boolean;
    /** Withdraw this input or target its owning run. Commands have no cancellable receipt. */
    cancel?: () => Promise<void>;
  }>;
  /** Host-only: resolves the single verified member of a currently executing model-issued tool invocation. */
  toolOperationMember?(signal: AbortSignal): Promise<Extract<HumanActor, { kind: 'member' }>> | undefined;
  /** Host-owned delegated input attributed for operation authorization, not human authorship. */
  submitWorkflowPrompt(
    input: string | Extract<AgentMessage, { role: 'custom' }>,
    actor: Extract<HumanActor, { kind: 'member' }>,
    requestId?: string,
    authorize?: () => Promise<void>,
    /** Activation-local authority for this exact new input. Requires requestId and operationModelPrompt. */
    resolveOperationModelPrompt?: (
      context: Context,
      expectedVersion?: number,
    ) => Promise<{ content: string; version: number }>,
  ): Promise<{ settled: Promise<void> }>;
  /** Cancels an active run and directly admits one user message, preserving paused retained inputs. */
  submitUserPrompt(
    text: string | Extract<AgentMessage, { role: 'user' }>,
    images?: ImageContent[],
    submissionMode?: 'reject' | 'steer',
    actor?: HumanActor,
    expectedRunId?: string,
    displayedRevisions?: Revisions,
    options?: OperatorAdmissionOptions,
  ): Promise<{ receipt?: PoVoiceAdmissionReceipt; settled: Promise<void>; handledCommand?: boolean }>;
  prompt(text: string, images?: ImageContent[]): Promise<void>;
  /** Starts a run from an already-composed message, without awaiting the run. */
  admitMessage(message: AgentMessage): Promise<{ settled: Promise<void> }>;
  /**
   * Admits host-generated input through Durable, never through the operator queue.
   * `nextTurn` stages without writing or waking the agent and returns resolved settled.
   * Only the next ordinary user prompt admission flushes it, not automatic or internal runs.
   * Reuse requestId to deduplicate retries of steer/followUp admission.
   * During a user interruption the input is admitted after it, without delaying the return; `admitted` then
   * resolves once the input is durable, so a caller that acknowledges delivery awaits it.
   */
  submitInternalMessage(
    message: string | AgentMessage,
    delivery?: 'steer' | 'followUp' | 'nextTurn',
    requestId?: string,
    placementGuard?: string,
    options?: { metadata?: EntryMetadata; peerQueued?: boolean },
  ): Promise<{ settled: Promise<void>; admitted?: Promise<void>; heldAtAdmission?: InputHoldAtAdmission }>;
  /** A live, synchronous authority check for persisted peer inputs, including after reopen. */
  registerInputAuthority?(owner: string, check: (proof: string) => boolean): () => void;
  steer(
    message: string | AgentMessage,
    images?: ImageContent[],
    targetOperationId?: string,
    actor?: HumanActor,
    displayedRevisions?: Revisions,
  ): Promise<void>;
  followUp(
    message: string | AgentMessage,
    images?: ImageContent[],
    actor?: HumanActor,
    displayedRevisions?: Revisions,
    options?: OperatorAdmissionOptions,
  ): Promise<PoVoiceAdmissionReceipt>;
  /** Queues for the run after the current one, rather than into it. */
  nextRun(message: string | AgentMessage, images?: ImageContent[]): Promise<void>;
  abort(operationId?: string, scope?: 'all'): Promise<void>;
  /**
   * Cancels the current operation and waits for the lane to go idle. Unlike abort, it does not
   * wait on an external tool invocation, so session teardown can always stop a running turn.
   */
  interrupt(): Promise<void>;
  /** Admits a persisted continuation without waiting for its provider/tool work. */
  admitResume(): Promise<{ resumed: boolean; settled: Promise<void> }>;
  /** Continues a persisted in-flight operation; false when the lane had none. */
  resume(): Promise<boolean>;
  /**
   * Runs `conversation` of this runtime's Harness as a further lane with its own tools, prompt and hooks; the main
   * lane only. Disposal detaches the lane and releases its provider binding; it does not abort the durable task.
   */
  openLane(
    conversation: Conversation,
    options: DirectHarnessLaneOptions<TContext>,
  ): Promise<DirectHarnessRuntime<TContext>>;
  /** Removes a finished lane's tools, prompt and hooks from the Harness; the main lane only. */
  closeLane(conversationId: ConversationId): void;
  dispose(): Promise<void>;
}
