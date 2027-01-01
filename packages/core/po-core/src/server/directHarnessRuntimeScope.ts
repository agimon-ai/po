import {
  Harness,
  type TaskId,
  type LiveState,
  type Conversation,
  type ConversationId,
  type EntryRecord,
  type Submission,
  type SubmissionDraft,
  type SubmissionId,
  type HarnessSettings,
  type ToolRegistration,
  type Registry,
  type Storage,
  type AgentEvent,
  type EntryId,
  type EntryMetadata,
} from '@agimon-ai/po-agent';
import type { ExecutionEnv } from '@agimon-ai/po-agent/env';
import type { Context } from '@agimon-ai/po-contract/context';
import type {
  Models,
  MutableModels,
  ImageContent,
  Message,
  AssistantMessage,
  ToolResultMessage,
} from '@earendil-works/pi-ai';

import type { PoClientMetadata } from '../schemas/clientMetadata';
import type { PoVoiceAdmissionReceipt } from '../schemas/headlessSession';
import type { PoHubMediaRegistration } from '../schemas/hubChannel';
import type { HumanActor } from '../schemas/humanIdentity';
import type { PoSessionStorage, PoPlatform } from '../schemas/platform';
import type { JsonValue } from '../schemas/sessionProtocol';
import type { ContextUsage } from '../services/contextUsage';
import type { MetadataIndexReader } from '../services/durableMetadataIndex/type';
import type { HeldInput, HeldQueue, PromptReceiptRequest } from '../services/durableQueue';
import type { ResumeSnapshots } from '../services/durableResumeSnapshots/type';
import type { ContextRequest } from '../services/turnSeams/type';
import type {
  DirectHarnessRuntime,
  DirectHarnessRuntimeOptions,
  DirectHarnessFrame,
  DirectHarnessEventListener,
  DirectHarnessLifecycle,
  AgentHarnessTool,
  AgentMessage,
  CheckpointMessageOptions,
  CompactionSummarySource,
  HarnessEvent,
  ManualCompactionOutcome,
  Entry,
  AgentHarnessResources,
} from '../types/server/directHarnessRuntime';
import type { InternalDeliveryRecord, LaneAttachment, LaneState } from './directHarnessRuntimeHelpers';
import type { operatorReceipts, OperatorTicket } from './directHarnessRuntimeReceipts';

/** One lane's agent events over the po-agent conversation transport's lossless control tier. */
export interface ConversationEventStream {
  /** The last entry when the stream attached, used to link subsequent entries. */
  readonly predecessorId: EntryId | undefined;
  /** Deliver each commit's events in commit order, one batch at a time; `report` gets listener failures. */
  start(listener: (events: AgentEvent[], context: Context) => Promise<void>, report: (error: unknown) => void): void;
  /** Detach, then wait for the batches already queued. */
  stop(): Promise<void>;
}

export interface ObservedCompactionMeta {
  source: CompactionSummarySource;
  fromHook: boolean;
  model?: string;
  tokensBefore?: number;
  details?: JsonValue;
}
export type OperationPromptResolver = NonNullable<Parameters<DirectHarnessRuntime['submitWorkflowPrompt']>[4]>;
export type RenderedPrompt = {
  sections: Readonly<Record<string, string>>;
  tail: Readonly<Record<string, string>>;
  onDispatch?: () => void;
};

/** The shared mutable state of one lane runtime: every closure of createLaneRuntime reads and writes it here. */
export interface LaneRuntimeScope<TContext extends object | undefined> {
  options: DirectHarnessRuntimeOptions<TContext>;
  attached: LaneAttachment | undefined;
  context: Context;
  platform: PoPlatform;
  storage: PoSessionStorage;
  projection: { storage: Storage; snapshots: ResumeSnapshots; metadataIndex: MetadataIndexReader };
  snapshotValidators: Map<string, { schemaId: string; accepts: (data: unknown) => boolean; dispose(): void }>;
  registry: Registry<ToolRegistration<object, JsonValue, JsonValue>>;
  environment: ExecutionEnv | undefined;
  laneProviderSessions: LaneAttachment['laneProviderSessions'];
  releaseProviderSession?: () => Promise<void>;
  manualCompaction: { conversationId?: string; clear?: boolean };
  extensionName: string;
  fitProviderImages: (messages: Message[]) => Promise<Message[]>;
  terminatingCalls: Set<string>;
  hookedArgs: Map<string, Record<string, JsonValue>>;
  thrownFailures: Map<
    string,
    {
      kind: string;
      reason: string;
      operation?: { kind: 'tool' | 'codemode'; name: string };
      code?: string;
      ran?: boolean;
      phase?: 'before' | 'after';
    }
  >;
  compactionMetaByTaskId: Map<string, ObservedCompactionMeta>;
  recordCompactionMeta: (taskId: string, meta: ObservedCompactionMeta) => void;
  isSubstantiveCompactionEntry: (raw: EntryRecord) => boolean;
  hasSubstantiveManualCompactionContent: (view: Awaited<ReturnType<Conversation['context']>>) => boolean;
  assertUnlocked: () => void;
  resources: AgentHarnessResources;
  tools: AgentHarnessTool<TContext>[];
  state: LaneState;
  settings: HarnessSettings;
  receipts: ReturnType<typeof operatorReceipts>;
  inputAuthorities: Map<string, (proof: string) => boolean>;
  listeners: Set<(frame: DirectHarnessFrame) => void>;
  eventListeners: Set<DirectHarnessEventListener>;
  checkpointBoundaries: Set<{
    active: boolean;
    callback: Parameters<NonNullable<DirectHarnessRuntime['registerCheckpointBoundary']>>[0];
  }>;
  toolBoundaryQueue: { run: () => Promise<void>; reject: (error: unknown) => void }[];
  toolBoundaryDrain: Promise<void> | undefined;
  flushToolBoundary: () => Promise<void>;
  emit: (frame: DirectHarnessFrame) => void;
  writable: <T>(work: () => Promise<T>) => Promise<T>;
  sourceModels: Models | MutableModels;
  operationModelPrompt:
    | ((
        actors: readonly HumanActor[],
        context: Context,
        expectedVersion?: number,
      ) => Promise<{ content: string; version: number }>)
    | undefined;
  currentRun?: () => LiveState['run'];
  executionGrants: Map<string, () => boolean>;
  operationGrants: Map<
    string,
    {
      submissionId: SubmissionId;
      resolve: (context: Context, expectedVersion?: number) => Promise<{ content: string; version: number }>;
    }
  >;
  operationGrantKey: (conversationId: ConversationId, requestId: string) => string;
  operationAuthority: (
    inputs: readonly SubmissionId[],
    conversationId: ConversationId,
    ctx: Context,
    executionKeys?: string[],
  ) => Promise<
    | {
        actors: { readonly kind: 'member'; readonly issuer: string; readonly subject: string }[];
        resolve:
          | ((context: Context, expectedVersion?: number) => Promise<{ content: string; version: number }>)
          | undefined;
      }
    | undefined
  >;
  toolMembers: WeakMap<AbortSignal, () => Promise<Extract<HumanActor, { kind: 'member' }>>>;
  preparedRequests: WeakMap<Message, () => Promise<void>>;
  windowResetThrough?: number;
  models: Models;
  resolveToolContext: (ctx: Context) => Promise<TContext>;
  nativeTool: (tool: AgentHarnessTool<TContext>) => ToolRegistration;
  offered: readonly ToolRegistration[];
  shownOrder: readonly string[];
  inShownOrder: (previous: readonly string[], keys: readonly string[]) => string[];
  inOfferedOrder: (candidates: readonly AgentHarnessTool<TContext>[]) => ToolRegistration[];
  offeredTools: () => ToolRegistration[];
  readTranscriptOrder: (ctx: Context) => Promise<void>;
  listedSections: () => readonly string[];
  rendered: RenderedPrompt | undefined;
  renderPrompt: (request: ContextRequest, ctx: Context) => Promise<RenderedPrompt>;
  install: () => void;
  harness: Harness;
  conversation: Conversation;
  sessionId: string;
  laneName: string;
  resolveExited: (code: number) => void;
  exited: Promise<number>;
  laneRecord: HeldQueue;
  readRecord: () => Promise<HeldQueue>;
  changeRecord: <T>(change: (record: HeldQueue, tx?: import('@agimon-ai/po-agent').Tx) => T) => Promise<T>;
  admissionRevision: number;
  releaseAdmissions: number;
  trackReleaseAdmission: <A extends unknown[], R>(admit: (...args: A) => Promise<R>) => (...args: A) => Promise<R>;
  userAdmission: boolean;
  promptAdmissions: number;
  userAdmissionSettled: Promise<void>;
  releaseUserAdmission: (() => void) | undefined;
  guardUserAdmission: () => void;
  external: string | undefined;
  externalAbort: AbortController | undefined;
  switchTask?: string;
  switchBoundary?: {
    generation?: TaskId;
    park(id: TaskId): Promise<void>;
    resume(): void;
  };
  switchGate?: { owner?: string; released: Promise<void>; open(): void };
  compactionAdmission: boolean;
  nativeExecution: () => Promise<
    | { id: string; kind: 'run'; status: 'aborting' | 'open' }
    | { id: string; kind: 'compaction'; status: 'aborting' | 'open' }
    | null
  >;
  execution: () => Promise<
    | { id: string; kind: 'run'; status: 'aborting' | 'open' }
    | { id: string; kind: 'compaction'; status: 'aborting' | 'open' }
    | { id: string; kind: 'navigation'; status: 'open' }
    | null
  >;
  clearSettledAbort: (expectedId?: string) => Promise<boolean>;
  runAtToolBoundary: <T>(callback: () => Promise<T>) => Promise<T>;
  readLifecycle: () => Promise<DirectHarnessLifecycle>;
  publishChain: Promise<unknown>;
  publish: () => Promise<DirectHarnessLifecycle>;
  /** Bumped on every publish; a waiting external operation rechecks the lane when it changes. */
  laneEpoch: number;
  laneWaiters: Set<() => void>;
  watcher: ConversationEventStream | undefined;
  eventsSettled: Promise<void>;
  updateDepth: number;
  updateBytes: number;
  totalQueuedDepth: number;
  queueBudget: { used: number };
  peakUpdateDepth: number;
  peakUpdateBytes: number;
  updateDrainStarted: number;
  queueOverloaded: boolean;
  maxExtensionQueueDepth: number;
  maxExtensionQueueBytes: number;
  estimateEventBytes: (event: HarnessEvent) => number;
  handleQueueOverload: (
    queueName: 'extension_updates' | 'conversation_events',
    depth: number,
    estimatedBytes: number,
  ) => void;
  enqueueDelivery: (event: HarnessEvent, eventContext: Context, bytes?: number) => void | Promise<void>;
  settling: string | undefined;
  settlementHook?: { name: string };
  settleCohort: { runId: string; writes: Promise<SubmissionId>[] } | undefined;
  promotingCohort: boolean;
  stopAdmissions: number;
  admittingInternal: Set<string>;
  reconcilingInternal: Map<string, Promise<void>>;
  internalDelivery: Map<SubmissionId, { done: Promise<void>; resolve: () => void }>;
  deliveredInputs: Set<SubmissionId>;
  nextTurnMessages: AgentMessage[];
  /** Metadata of staged nextTurn messages, by message identity. */
  nextTurnMetadata: Map<AgentMessage, EntryMetadata>;
  /** The provider identity this lane bound, for bridge lifecycle signals; absent without a bound bridge. */
  providerSessionId?: string;
  /** Write nextTurnMessages and internalDeliveries through to their durable docs (plan P4); absent on child lanes. */
  persistNextTurn?: () => void;
  persistInternal?: () => void;
  deferredInternalCount: number;
  flushNextTurn: () => Promise<void>;
  logicalLoopActive: boolean;
  lastAssistant: AssistantMessage | undefined;
  partial: AssistantMessage | undefined;
  activeRunId: string | undefined;
  runEntryIds: Map<string, Set<string>>;
  toolResults: ToolResultMessage[];
  deliver: (event: HarnessEvent, eventContext: Context) => Promise<void>;
  attach: () => Promise<void>;
  internalDeliveries: Map<string, InternalDeliveryRecord>;
  reconcileInternal: (requestId: string, item: InternalDeliveryRecord) => Promise<void>;
  reconcile: () => Promise<void>;
  submitInput: (
    draft: SubmissionDraft & { requestId: string },
    resolve?: OperationPromptResolver,
    replacement?: { id: string; emptyPauseRevision: number | undefined },
    displayedRevisions?: Record<string, number>,
    ordinary?: PromptReceiptRequest,
  ) => Promise<Submission>;
  handingOff: Set<string>;
  canPromoteCohort: () => boolean;
  promoteCohort: () => Promise<boolean>;
  dispatching: Promise<void> | undefined;
  dispatchRequested: boolean;
  dispatch: () => Promise<void>;
  humanEntry: (
    message: string | AgentMessage,
    images: ImageContent[] | undefined,
    actor?: HumanActor,
    origin?: 'person',
  ) => Promise<{ kind: string; data: JsonValue } | undefined>;
  enqueue: (
    message: string | AgentMessage,
    images: ImageContent[] | undefined,
    delivery: HeldInput['delivery'],
    explicitQueue: boolean,
    entry?: Awaited<
      ReturnType<
        (
          message: string | AgentMessage,
          images: ImageContent[] | undefined,
          actor?: HumanActor,
        ) => Promise<{ kind: string; data: JsonValue } | undefined>
      >
    >,
    displayedRevisions?: Record<string, number>,
    ticket?: OperatorTicket,
    ordinary?: PromptReceiptRequest,
    heldId?: ReturnType<typeof crypto.randomUUID>,
  ) => Promise<{ id: ReturnType<typeof crypto.randomUUID> }>;
  queued: (
    message: string | AgentMessage,
    images: ImageContent[] | undefined,
    delivery: 'followUp' | 'nextRun',
    actor?: HumanActor,
    displayedRevisions?: Record<string, number>,
    ticket?: OperatorTicket,
  ) => Promise<PoVoiceAdmissionReceipt>;
  dispatchCommand: (
    value: string,
    clientMetadata?: PoClientMetadata,
    mediaRegistration?: PoHubMediaRegistration,
  ) => Promise<boolean>;
  settleSubmittedPrompt: (
    submission: Submission,
    onAuthExpired: () => void,
    beforeEventsSettled?: (status: Awaited<ReturnType<Submission['wait']>>) => Promise<void>,
  ) => Promise<void>;
  admit: (
    message: string | AgentMessage,
    images?: ImageContent[],
    mode?: 'steer' | 'followUp',
    clientMetadata?: PoClientMetadata,
    actor?: HumanActor,
    displayedRevisions?: Record<string, number>,
    mediaRegistration?: PoHubMediaRegistration,
    workflowActor?: Extract<HumanActor, { kind: 'member' }>,
    requestId?: string,
    authorize?: () => Promise<void>,
    resolveOperationModelPrompt?: (
      context: Context,
      expectedVersion?: number,
    ) => Promise<{ content: string; version: number }>,
    ticket?: OperatorTicket,
    ordinary?: PromptReceiptRequest,
  ) => ReturnType<DirectHarnessRuntime<TContext>['submitPrompt']>;
  abort: (
    operationId?: string,
    shutdown?: boolean,
    pauseOnEmpty?: boolean,
    replacement?: HeldInput,
    background?: boolean,
  ) => Promise<number | 'target_ended' | undefined>;
  interrupt: () => Promise<void>;
  admitUser: <T>(work: () => Promise<T>) => Promise<T>;
  submitUserPrompt: (
    message: string | Extract<AgentMessage, { role: 'user' }>,
    images?: ImageContent[],
    submissionMode?: 'reject' | 'steer',
    actor?: HumanActor,
    expectedRunId?: string,
    displayedRevisions?: Record<string, number>,
    ticket?: OperatorTicket,
  ) => Promise<{ receipt?: PoVoiceAdmissionReceipt; settled: Promise<void>; handledCommand?: boolean }>;
  recover: (stage?: 'admission' | 'resume') => Promise<void>;
  admissionBusy: () => boolean;
  runExternalOperation: <T>(
    work: (signal: AbortSignal) => Promise<T>,
    { signal, waitMs }?: { signal?: AbortSignal; waitMs?: number },
  ) => Promise<T>;
  appendEntry: (entry: SubmissionDraft & { type: 'write' }) => Promise<string>;
  restoreCustomContextMessages: (
    messages: readonly Message[],
    view: Awaited<ReturnType<Conversation['context']>>,
  ) => AgentMessage[];
  readEntries: () => Promise<{ entries: Entry[]; leafId: string | null }>;
  getContextUsage: () => Promise<ContextUsage | undefined>;
  getSessionStats: () => Promise<{
    messageCount: number;
    totalMessages: number;
    userMessages: number;
    assistantMessages: number;
    toolCalls: number;
    toolResults: number;
    tokens: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
    cost: number;
    totalCost: number;
    usage: {
      input: number;
      output: number;
      cacheRead: number;
      cacheWrite: number;
      totalTokens: number;
      cost: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
    };
    contextUsage?: ContextUsage | undefined;
    sessionId: string;
  }>;
  getSessionUsage: () => Promise<import('../schemas/hubChannel').PoHubSessionUsage>;
  stopReleaseGeneration?: number;
  stopReleaseTimer?: ReturnType<typeof setTimeout> | undefined;
  disposePromise: Promise<void> | undefined;
  dispose: () => Promise<void>;
  recordUsage: DirectHarnessRuntime<TContext>['recordUsage'];
  removeQueued: DirectHarnessRuntime<TContext>['removeQueued'];
  commitCheckpointMessage: (
    registration: { active: boolean },
    lane: Conversation,
    message: AgentMessage,
    ctx: Context,
    scopeIsOpen?: () => boolean,
    taskId?: TaskId,
    messageOptions?: CheckpointMessageOptions,
  ) => Promise<string | undefined>;
  appendMessage: (message: AgentMessage, requestId?: string, metadata?: EntryMetadata) => Promise<string>;
  appendMessageOnce: (message: AgentMessage, requestId: string, metadata?: EntryMetadata) => Promise<string>;
  mainOnly: () => void;
  startManualCompaction: (
    instructions: string | undefined,
    clear: boolean,
    options: {
      allowNoopShortCircuit: boolean;
      summaryAttempt?: string;
      beginSummaryCommit?: () => boolean;
      switchSignal?: AbortSignal;
    },
  ) => Promise<
    | { status: 'noop'; reason: 'nothing_to_compact' }
    | {
        status: 'accepted';
        taskId: string;
        settledWithRaw: Promise<{ outcome: ManualCompactionOutcome; rawOutcome?: unknown }>;
      }
  >;
  runtime: DirectHarnessRuntime<TContext>;
  createLaneRuntime: <TContext extends object | undefined>(
    options: DirectHarnessRuntimeOptions<TContext>,
    attached: LaneAttachment | undefined,
  ) => Promise<DirectHarnessRuntime<TContext>>;
}
