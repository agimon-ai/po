import type { Context } from '@agimon-ai/po-contract/context';
import { withAbortSignal, withoutAbortSignal } from '@agimon-ai/po-contract/context';
import type { ExecutionEnv } from '@agimon-ai/po-contract/env';
import type { JsonValue } from '@agimon-ai/po-contract/json';
import type { Models } from '@earendil-works/pi-ai';
import { cleanupSessionResources } from '@earendil-works/pi-ai/session-resources';
import { estimateMessageTokens } from '@earendil-works/pi-ai/utils/estimate';
import {
  type ClientIdentity,
  mergeClientIdentity,
  PI_ATTRIBUTION,
  withClientIdentity,
} from '@earendil-works/pi-ai/utils/identity';

import { contained, SessionImpl } from '../session';
import { materializeDocument, resolveAddress } from '../session/documents';
import { ResetEntry } from '../session/entries';
import type { SignalResult, SignalToken } from '../session/signals';
import { hostTimers } from '../session/timers';
import type { Transaction } from '../session/transaction';
import type {
  CommitOptions,
  ConversationId,
  ConversationOwnership,
  ConversationRecord,
  Cursor,
  EntryId,
  EntryQuery,
  EntryRecord,
  Observation,
  Observer,
  Page,
  Report,
  ReportInfo,
  Storage,
  SubmissionId,
  TaskId,
  TaskRecord,
  Tx,
} from '../session/types';
import { ROOT_CONVERSATION_ID } from '../session/types';
import { AgentDoc, configure, createAgent, resolveAgent, resolveSettings } from './agent';
import { type CompactionInput, createCompaction, estimateContext, validateActiveToolBoundary } from './compaction';
import { readContext, readTranscriptOrder } from './context';
import { type GenerationCheckpoint, reconcilePendingBoundary } from './generation';
import { InboxDoc, withdrawAbortedInputs } from './inbox';
import { LIMITS_RESTARTS, LiveDoc, type LiveState, settleSchedulerOutcome } from './live';
import { ProviderDoc } from './provider';
import { BUILTIN_TASKS } from './registry';
import { type InvocationBinding, TaskScheduler } from './scheduler';
import { Submissions } from './submissions';
import { type TaskGraph, TaskGraphView, type TaskGraphWatch } from './taskGraph';
import { recordReport, spanEvent } from './telemetry';
import { gatedCall, keepsChildren } from './tool';
import type {
  ActiveToolCompactionRequest,
  Agent,
  AgentChange,
  CompactionResult,
  ContextView,
  Conversation,
  ConversationAbortOptions,
  ConversationAbortResult,
  ConversationCreateOptions,
  ConversationHandle,
  ConversationInit,
  ConversationWatch,
  HarnessInspection,
  HarnessOptions,
  HarnessSettings,
  Harness as HarnessType,
  RegistrySnapshot,
  SettledTask,
  Submission,
  SubmissionDraft,
  ToolRegistration,
  Wake,
} from './types';
import { addUsageState, UsageDoc, type UsageState } from './usage';
import { conversationEntries, scanAll } from './util';
import { type ConversationView, ConversationViews, type ConversationWindow } from './view';

const SCAN_PAGE_SIZE = 256;

type CreateTarget =
  | { readonly kind: 'root' }
  | { readonly kind: 'independent'; readonly ownership: ConversationOwnership }
  | {
      readonly kind: 'fork';
      readonly parentId: ConversationId;
      readonly at: EntryId;
      readonly ownership: ConversationOwnership;
    };

/** What the conveniences apply in the creating commit, after the creation hook. */
type CreateOptions = { readonly agent?: AgentChange; readonly init?: ConversationInit };

/** Harness-private services used by Conversation handles. */
type ConversationHost<Tool extends ToolRegistration> = {
  readonly harness: HarnessImpl<Tool>;
  readonly storage: Storage;
  readonly tasks: TaskScheduler;
  readonly submissions: Submissions;
  readonly views: ConversationViews;
  readonly now: () => number;
  create(target: CreateTarget, options: CreateOptions, context: Context): Promise<Conversation>;
};

/** Key of the Harness's internal index-size getter, for tests. */
export const SCHEDULER_INDEX_SIZES = Symbol.for('pi-durable.schedulerIndexSizes');

/** Key of the Harness's internal idle-state getter (kept contexts against a full recompute), for tests. */
export const SCHEDULER_IDLE_STATE = Symbol.for('pi-durable.schedulerIdleState');

class ConversationImpl<Tool extends ToolRegistration> implements Conversation {
  readonly id: ConversationId;
  readonly #host: ConversationHost<Tool>;

  constructor(id: ConversationId, host: ConversationHost<Tool>) {
    this.id = id;
    this.#host = host;
  }

  agent(context: Context): Promise<Agent> {
    return this.#host.harness.resolveAgent(this.id, undefined, context);
  }

  configure(change: AgentChange, context: Context): Promise<void> {
    return this.#host.harness.commitWith((tx) => configure(tx, this.id, change), context);
  }

  submit(submission: SubmissionDraft, context: Context): Promise<Submission> {
    return this.#host.submissions.submit(this.id, submission, context);
  }

  admit(tx: Tx, submission: SubmissionDraft): Promise<SubmissionId> {
    return this.#host.submissions.admit(tx, this.id, submission);
  }

  async compact(
    instructions: string | undefined,
    context: Context,
    boundary?: TaskId,
    summaryAttempt?: string,
  ): Promise<TaskId<CompactionResult>> {
    this.#host.tasks.resume();
    const input = {
      reason: 'manual',
      ...(summaryAttempt === undefined ? {} : { summaryAttempt }),
      ...(instructions === undefined ? {} : { instructions }),
    } as const;
    return this.#host.harness.commitWith(async (tx) => {
      if (boundary !== undefined) {
        const live = await tx.doc(LiveDoc, this.id);
        if (!instructions?.startsWith('[po-settings-switch]') || live.run?.taskId !== boundary || !live.tools?.length)
          throw new Error('Settings switch tool boundary expired.');
      }
      return createCompaction(tx, this.id, input, boundary);
    }, context);
  }

  async compactActiveTool(request: ActiveToolCompactionRequest, context: Context): Promise<TaskId<CompactionResult>> {
    if (!request.callId) throw new Error('Active-tool compaction requires a callId.');
    if (!request.summaryAttempt) throw new Error('Active-tool compaction requires a summaryAttempt.');
    this.#host.tasks.resume();
    return this.#host.harness.commitWith(async (tx) => {
      const live = await tx.doc(LiveDoc, this.id);
      if (live.run === undefined) {
        throw new Error('Active-tool compaction requires an active generation.');
      }
      const generationTaskId = live.run.taskId;
      const matchingSlots = (live.tools ?? []).filter((slot) => slot.callId === request.callId);
      if (matchingSlots.length !== 1) {
        throw new Error(
          matchingSlots.length === 0
            ? `Active tool call ${request.callId} is not present in the current round.`
            : `Active tool call ${request.callId} is duplicated in the current round.`,
        );
      }
      const slot = matchingSlots[0]!;
      if (slot.unoffered || slot.status !== 'running' || slot.taskId === undefined) {
        throw new Error(`Active tool call ${request.callId} is not running (status: ${slot.status}).`);
      }
      const generation = await tx.task(generationTaskId);
      const genCheckpoint = generation?.state.checkpoint as Partial<GenerationCheckpoint> | null;
      const assistant = genCheckpoint?.phase === 'tools' ? genCheckpoint.assistant : undefined;
      if (assistant === undefined) {
        throw new Error('Active-tool compaction generation is not in tools phase.');
      }
      const activeTool = {
        generationTaskId,
        toolTaskId: slot.taskId,
        assistant,
        callId: request.callId,
        summaryAttempt: request.summaryAttempt,
      };
      const boundary = await validateActiveToolBoundary(tx, this.id, live, activeTool);
      if (!boundary.ok) throw new Error(boundary.reason);
      for (const status of live.compactions ?? []) {
        const existing = await tx.task(status.taskId);
        if (
          existing &&
          existing.state.status !== 'terminal' &&
          (existing.input as Partial<CompactionInput> | null)?.activeTool?.assistant === assistant
        ) {
          const conflict = new Error(
            'Another active-tool compaction is already running for the current assistant round.',
          ) as Error & { code: string };
          conflict.code = 'active_tool_compaction_conflict';
          throw conflict;
        }
      }
      const input: CompactionInput = {
        reason: 'manual',
        summaryAttempt: request.summaryAttempt,
        ...(request.instructions === undefined ? {} : { instructions: request.instructions }),
        activeTool,
      };
      return createCompaction(tx, this.id, input, generationTaskId);
    }, context);
  }

  async reset(handoff: string | undefined, context: Context): Promise<void> {
    const model =
      handoff === undefined
        ? {}
        : { model: [{ role: 'user', content: handoff, timestamp: this.#host.now() } as const] };
    const entry = { kind: ResetEntry.kind, head: 'self', ...model } as const;
    await this.#host.submissions.submit(this.id, { type: 'write', entry }, context);
  }

  commit<T>(change: (tx: Tx) => T | Promise<T>, context: Context, options?: CommitOptions): Promise<T> {
    return this.#host.harness.commitWith(change, context, { conversationId: this.id }, options);
  }

  context(context: Context, options?: { readonly at?: EntryId }): Promise<ContextView> {
    return readContext(this.#host.harness, this.#host.storage, this.id, context, options?.at);
  }

  async contextBudget(context: Context, isUser: (entry: ContextView['entries'][number]) => boolean) {
    const view = await this.context(context);
    let userTokens = 0;
    for (const [index, entry] of view.entries.entries()) {
      if (!isUser(entry)) continue;
      for (const message of view.contributions[index]!)
        if (message.role === 'user') userTokens += estimateMessageTokens(message);
    }
    // Provider usage includes the system prefix and tools. A switch can only shrink messages.
    const messageTokens = view.messages.reduce((sum, message) => sum + estimateMessageTokens(message), 0);
    return { tokens: estimateContext(view, []), userTokens, messageTokens };
  }

  transcriptOrder(context: Context) {
    return readTranscriptOrder(this.#host.harness, this.#host.storage, this.id, context);
  }

  entries(
    query: Omit<EntryQuery, 'conversationId'>,
    limit: number,
    cursor: Cursor | undefined,
    context: Context,
  ): Promise<Page<EntryRecord, Cursor>> {
    const scan = conversationEntries(this.id, query);
    return this.#host.harness.readOnLine((storage) => storage.scanEntries(scan, limit, cursor, context));
  }

  entry(id: EntryId, context: Context): Promise<EntryRecord | undefined> {
    return this.#host.harness.readOnLine(async (storage) => (await storage.entry(this.id, id, context))?.entry);
  }

  entryById(id: EntryId, context: Context): Promise<EntryRecord | undefined> {
    return this.#host.harness.readOnLine(async (storage) => (await storage.entry(id, context))?.entry);
  }

  latestHeadMarker(
    atOrBeforeEntryId: EntryId | undefined,
    context: Context,
  ): Promise<(EntryRecord & { readonly head: EntryId }) | undefined> {
    return this.#host.harness.readOnLine((storage) =>
      storage.findLatestHeadMarker(this.id, atOrBeforeEntryId, context),
    );
  }

  fork(at: EntryId, options: ConversationCreateOptions, context: Context): Promise<Conversation> {
    return this.#host.create({ kind: 'fork', parentId: this.id, at, ownership: options.ownership }, options, context);
  }

  async abort(context: Context, options?: ConversationAbortOptions): Promise<ConversationAbortResult> {
    this.#host.tasks.resume();
    return this.#host.tasks.abortConversation(this.id, options?.background === true, context, options?.wait);
  }

  async preemptRun(runId: string, context: Context): Promise<'preempted' | 'target_ended'> {
    const run = (await this.#host.harness.snapshot(LiveDoc, this.id, context))?.run;
    if (!run?.runId || run.runId !== runId || run.afterRun !== undefined || run.yield !== undefined) {
      return 'target_ended';
    }
    // Signals a streaming request only; otherwise the steer lands at the run's next boundary anyway.
    this.#host.tasks.preempt(run.taskId);
    return 'preempted';
  }

  async abortBackground(context: Context): Promise<void> {
    await this.#host.tasks.abortScopeWith(this.id, true, context, 'backgroundOnly');
  }

  abortRun(
    runId: string,
    context: Context,
    preserve?: (tx: Tx, alreadyAborting: boolean) => Promise<void>,
    background = false,
  ) {
    return this.#host.tasks.abortScope(this.id, background, context, { runId, preserve });
  }

  async waitForIdle(context: Context): Promise<void> {
    this.#host.tasks.resume();
    return this.#host.tasks.waitForIdle(this.id, context);
  }

  watch(context: Context, window?: ConversationWindow): Promise<ConversationWatch> {
    return this.#host.views.watch(this.id, context, window);
  }
}

/** Request identity of a Harness's model requests: pi-ai's defaults with provider attribution to pi. */
export const DEFAULT_HARNESS_IDENTITY: ClientIdentity = { attribution: PI_ATTRIBUTION };

/**
 * `HarnessOptions.models` as a function with `HarnessOptions.identity` applied. A plain `Models` is wrapped once; a
 * function's result is wrapped at each call.
 */
function currentModels(models: HarnessOptions['models'], identity: ClientIdentity | undefined): () => Models {
  const merged = mergeClientIdentity(DEFAULT_HARNESS_IDENTITY, identity) ?? DEFAULT_HARNESS_IDENTITY;
  if (typeof models === 'function') return () => withClientIdentity(models(), merged);
  const wrapped = withClientIdentity(models, merged);
  return () => wrapped;
}

/** `HarnessOptions.settings` as a function: plain settings, or none, are returned at every call. */
function currentSettings(settings: HarnessOptions['settings']): () => HarnessSettings | undefined {
  return typeof settings === 'function' ? settings : () => settings;
}

/** Session kernel extended with conversation handles and a registry. */
class HarnessImpl<Tool extends ToolRegistration> extends SessionImpl implements HarnessType {
  readonly #options: HarnessOptions<Tool>;
  readonly #hostSettings: () => HarnessSettings | undefined;
  readonly #report: (error: unknown, info: ReportInfo, context?: Context) => void;
  readonly #host: ConversationHost<Tool>;
  readonly #tasks: TaskScheduler;
  readonly #submissions: Submissions;
  readonly #taskGraph: TaskGraphView;
  readonly #background: Context;

  constructor(rawStorage: Storage, options: HarnessOptions<Tool>, context: Context) {
    const report = safeReport(options.onReport);
    const now = safeNow(options.now, report);
    const hostSettings = currentSettings(options.settings);
    // Read at each use, as all settings are, but only these fields: they are read on every commit.
    super(
      rawStorage,
      now,
      () => hostSettings()?.documentRetentionMs,
      options.setTimer,
      options.readOnly === true,
      () => hostSettings()?.progress?.persistWithinMs,
    );
    // Every component reads and writes through the Session's failure guard: `rawStorage` serves only `super()`.
    const storage = this.storage;
    this.#options = options;
    this.#background = withoutAbortSignal(context);
    this.#report = report;
    this.#hostSettings = hostSettings;
    const settings = () => resolveSettings(hostSettings());
    this.#tasks = new TaskScheduler({
      tracer: options.tracer,
      session: this,
      storage,
      registry: options.registry,
      runInTaskContext: options.runInTaskContext,
      awaitContextReady: options.awaitContextReady,
      models: currentModels(options.models, options.identity),
      agent: (id, snapshot, callContext) => this.resolveAgent(id, snapshot as RegistrySnapshot<Tool>, callContext),
      settings,
      env: (id, callContext) => this.buildEnv(id, callContext),
      now,
      onWake: options.onWake,
      timers: hostTimers(options.setTimer, (error) => report(error, { kind: 'host_error', callback: 'setTimer' })),
      writeAtClose: (writes) => this.writeAtClose(writes),
      report: this.#report,
      limitsRestarts: (kind) => LIMITS_RESTARTS.has(kind),
      keepsAbandoned: keepsChildren,
      gated: gatedCall,
      settleOutcome: (tx, record, outcome) =>
        settleSchedulerOutcome(tx, record, outcome, {
          afterFailedRun: settings().afterFailedRun,
          continueLater: (id) => this.#continueLater(id),
        }),
      withdrawInputs: withdrawAbortedInputs,
      conversation: async (id, binding, callContext) => {
        const record = await this.readOnLine((line) => line.conversation(id, callContext));
        return record === undefined ? undefined : boundConversation(id, binding, this.#submissions, this.#tasks);
      },
      context: withoutAbortSignal(context),
      readOnly: options.readOnly === true,
    });
    const emit = options.onInputLifecycle;
    this.#submissions = new Submissions(
      this,
      now,
      settings,
      () => this.#tasks.resume(),
      (taskId) => this.#tasks.steer(taskId),
      options.tracer,
      emit &&
        ((event) =>
          contained(
            () => emit(event),
            (error) => report(error, { kind: 'listener_error' }),
          )),
    );
    this.#taskGraph = new TaskGraphView(this, {
      blocked: (record) => this.#tasks.blockedReason(record),
      subscribeBlocked: (listener) => this.#tasks.subscribeBlocked(listener),
    });
    this.#host = {
      harness: this,
      storage,
      tasks: this.#tasks,
      submissions: this.#submissions,
      views: new ConversationViews(this),
      now,
      create: (target, createOptions, context) => this.#create(target, createOptions, context),
    };
  }

  /** Resolve a conversation's committed `pi.agent` against `snapshot`, or the current one, and the current settings. */
  async resolveAgent(
    id: ConversationId,
    snapshot: RegistrySnapshot<Tool> | undefined,
    context: Context,
  ): Promise<Agent<Tool>> {
    const registry = snapshot ?? this.#options.registry.snapshot();
    const state = await this.snapshot(AgentDoc, id, context);
    return resolveAgent(state, registry, resolveSettings(this.#hostSettings()), (error, extension) =>
      this.#report(error, { kind: 'extension_error', conversationId: id, extension }, context),
    );
  }

  /** Build a conversation's environment from its current `cwd`; `undefined` without an `env` option. */
  async buildEnv(id: ConversationId, context: Context): Promise<ExecutionEnv | undefined> {
    const build = this.#options.env;
    if (build === undefined) return undefined;
    const cwd = (await this.snapshot(AgentDoc, id, context))?.cwd;
    return build({ conversationId: id, ...(cwd === undefined ? {} : { cwd }), read: this }, context);
  }

  /** Conversations whose failed run recorded a `continue` boundary in a commit still on the line. */
  readonly #continuing = new Set<ConversationId>();

  /** Run Phase B (`reconcilePendingBoundary`) for `id` after the terminating commit that recorded it. */
  #continueLater(id: ConversationId): void {
    // Queued on the line behind the scheduler's commit, so it reads that commit or finds the fence cleared.
    if (this.#continuing.size === 0) queueMicrotask(() => void this.#reconcileBoundaries());
    this.#continuing.add(id);
  }

  async #reconcileBoundaries(): Promise<void> {
    const ids = [...this.#continuing];
    this.#continuing.clear();
    const settings = resolveSettings(this.#hostSettings());
    for (const id of ids) {
      if (!this.#usable()) return;
      try {
        const started = await this.commitWith(
          (tx) => reconcilePendingBoundary(tx, id, settings, this.#host.now()),
          this.#background,
        );
        if (started) this.#tasks.resume();
      } catch (error) {
        // No extension code runs in this commit: as for the scheduler's own reconcile, a throw fails the Session.
        if (this.#usable()) this.fail(error);
        return;
      }
    }
  }

  #usable(): boolean {
    try {
      this.assertUsable();
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Reconcile surviving `running` tasks to `pending`, then re-queue Phase B for every conversation whose failed run
   * recorded a `continue` boundary that a crash left unreconciled (P1 restart scan). Part of open.
   */
  async openTasks(context: Context): Promise<void> {
    await this.#tasks.open(context);
    if (this.#options.readOnly === true) return;
    // Read from Storage, not through `snapshot()`: a document cached before the scheduler resumes would outlive the
    // commits that settle what `open` left pending.
    const pending = await this.readOnLine(async (storage) => {
      const found: ConversationId[] = [];
      const conversations = await scanAll((cursor) => storage.scanConversations({}, SCAN_PAGE_SIZE, cursor, context));
      for (const { id } of conversations) {
        const { address } = resolveAddress(LiveDoc.definition, [id, context]);
        const record = await storage.findDocument(address, 'current', context);
        const stored = record && (await storage.document(record.id, 'current', context));
        if (stored && (materializeDocument(LiveDoc.definition, stored) as LiveState).pendingBoundary !== undefined)
          found.push(id);
      }
      return found;
    });
    for (const id of pending) this.#continueLater(id);
  }

  resume(): void {
    this.assertUsable();
    this.#tasks.resume();
  }

  wake(): Wake {
    this.assertUsable();
    return this.#tasks.wake();
  }

  getTask<R>(id: TaskId<R>, context: Context): Promise<TaskRecord<JsonValue, JsonValue, R> | undefined> {
    return this.readOnLine((storage) => storage.task(id, context)) as Promise<
      TaskRecord<JsonValue, JsonValue, R> | undefined
    >;
  }

  /** Internal, for tests: sizes of the scheduler's ownership indexes. */
  get [SCHEDULER_INDEX_SIZES](): TaskScheduler['indexSizes'] {
    return this.#tasks.indexSizes;
  }

  /** Internal, for tests: the kept contexts' idle state and its disagreements with a full recompute. */
  get [SCHEDULER_IDLE_STATE](): TaskScheduler['idleState'] {
    return this.#tasks.idleState;
  }

  inspect(context: Context): Promise<HarnessInspection> {
    return this.readOnLine(async (storage) => {
      const { scheduling, tasks } = await this.#tasks.inspect(this.#options.registry.snapshot());
      const scan = (status: 'queued' | 'placed') =>
        scanAll((cursor) => storage.scanSubmissions({ status }, SCAN_PAGE_SIZE, cursor, context));
      const submissions = [...(await scan('queued')), ...(await scan('placed'))].sort((a, b) => a.id - b.id);
      return { scheduling, tasks, submissions };
    });
  }

  submission(id: SubmissionId, context: Context): Promise<Submission | undefined> {
    return this.#submissions.get(id, context);
  }

  abortSubmission(
    id: SubmissionId,
    context: Context,
    conversationId?: ConversationId,
  ): Promise<'aborted' | 'already_placed' | 'settled' | 'not_found'> {
    return this.#submissions.abort(id, context, conversationId);
  }

  abortTask(id: TaskId, context: Context, preserve?: (tx: Tx) => Promise<void>): Promise<'marked' | 'terminal'> {
    return this.#tasks.abort(id, context, false, preserve);
  }

  async signal<T>(
    taskId: TaskId,
    token: SignalToken<T>,
    key: string,
    value: T,
    context: Context,
  ): Promise<SignalResult> {
    this.#tasks.resume();
    return this.commitWith((tx) => tx.signal(taskId, token, key, value), context);
  }

  async waitForTask<R>(id: TaskId<R>, context: Context): Promise<SettledTask<R>> {
    this.#tasks.resume();
    return this.#tasks.waitForTask(id, context) as Promise<SettledTask<R>>;
  }

  async waitForIdle(context: Context): Promise<void> {
    this.#tasks.resume();
    return this.#tasks.waitForIdle(undefined, context);
  }

  /** Sum every conversation's committed `pi.usage`. Each document is read at its own point; totals only grow. */
  async usage(context: Context): Promise<UsageState> {
    const conversations = await this.readOnLine((storage) =>
      scanAll((cursor) => storage.scanConversations({}, SCAN_PAGE_SIZE, cursor, context)),
    );
    const total = UsageDoc.definition.initial();
    for (const { id } of conversations) {
      const state = await this.snapshot(UsageDoc, id, context);
      if (state !== undefined) addUsageState(total, state);
    }
    return total;
  }

  watchTaskGraph(context: Context): Promise<TaskGraphWatch> {
    return this.#taskGraph.watch(context);
  }

  async observeTaskGraph(observer: Observer<TaskGraph>, context: Context): Promise<Observation<TaskGraph>> {
    this.assertUsable();
    return this.#taskGraph.observe(observer, context);
  }

  async observeConversation(
    id: ConversationId,
    observer: Observer<ConversationView>,
    context: Context,
    window?: ConversationWindow,
  ): Promise<Observation<ConversationView>> {
    this.assertUsable();
    return this.#host.views.observe(id, observer, context, window);
  }

  root(
    context: Context,
    options?: { readonly agent?: AgentChange; readonly init?: ConversationInit },
  ): Promise<Conversation> {
    return this.#create({ kind: 'root' }, options ?? {}, context);
  }

  async conversation(id: ConversationId, context: Context): Promise<Conversation | undefined> {
    this.assertUsable();
    const record = await this.readOnLine((storage) => storage.conversation(id, context));
    return record === undefined ? undefined : new ConversationImpl(record.id, this.#host);
  }

  createConversation(options: ConversationCreateOptions, context: Context): Promise<Conversation> {
    return this.#create({ kind: 'independent', ownership: options.ownership }, options, context);
  }

  override report(error: unknown, info: ReportInfo = { kind: 'listener_error' }, context?: Context): void {
    this.#report(error, info, context);
  }

  /** The ownership memberships a commit's task changes write, from the scheduler's index. */
  protected override membershipKeys(tx: Transaction): readonly string[] | Promise<readonly string[]> {
    return this.#tasks.membershipKeys(tx);
  }

  /** Join task invocations before releasing provider resources, so none close while in use or outlive the Harness. */
  protected override beforeClose(): Promise<void> {
    const joined = this.#tasks.join();
    if (this.#tasks.providerSessionIds.size === 0) return joined;
    return joined.then(() => {
      for (const sessionId of this.#tasks.providerSessionIds) {
        contained(
          () => cleanupSessionResources(sessionId),
          (error) => this.#report(error, { kind: 'host_error', callback: 'models' }),
        );
      }
      this.#tasks.providerSessionIds.clear();
    });
  }

  async #create(target: CreateTarget, options: CreateOptions, context: Context): Promise<Conversation> {
    this.assertUsable();
    const id = await this.commitWith(async (tx) => {
      if (target.kind === 'root' && (await tx.conversation(ROOT_CONVERSATION_ID)) !== undefined) {
        return ROOT_CONVERSATION_ID;
      }
      const record =
        target.kind === 'root'
          ? await tx.createRootConversation()
          : target.kind === 'fork'
            ? await tx.forkConversation(target.parentId, target.at, { ownership: target.ownership })
            : await tx.createConversation({ ownership: target.ownership });
      if (options.agent !== undefined) await configure(tx, record.id, options.agent);
      if (options.init !== undefined) await options.init(tx, record.id);
      return record.id;
    }, context);
    return new ConversationImpl(id, this.#host);
  }

  /**
   * The built-in creation hook, in every commit that creates or forks a conversation: empty `pi.live`, `pi.inbox`, and
   * `pi.usage`, a fresh `pi.provider`, the conversation's `pi.agent` (see `createAgent()`), then
   * `HarnessOptions.conversationCreated`.
   */
  protected override async conversationCreated(tx: Transaction, record: ConversationRecord): Promise<void> {
    await tx.doc(LiveDoc, record.id);
    await tx.doc(InboxDoc, record.id);
    await tx.doc(UsageDoc, record.id);
    await tx.doc(ProviderDoc, record.id);
    await createAgent(tx, record);
    await this.#options.conversationCreated?.(tx, record);
  }
}

/**
 * Report to `onReport`, then count it and record its event. Never throws, since reports also come from inside Storage's
 * `adopt`: a throwing `onReport` is dropped, and so is a throwing metric or event, as reporting it would report again.
 */
function safeReport(
  onReport: ((report: Report) => void) | undefined,
): (error: unknown, info: ReportInfo, context?: Context) => void {
  return (error, info, context) => {
    if (onReport !== undefined) {
      contained(
        () => onReport({ ...info, error }),
        () => {},
      );
    }
    const attributes: Record<string, unknown> = {
      type: info.kind,
    };
    switch (info.kind) {
      case 'task_faulted':
      case 'task_interrupted':
      case 'task_outdated':
        attributes.reason = info.reason;
        attributes.extension = info.extension;
        attributes['task.id'] = info.task.id;
        break;
      case 'migration_failed':
      case 'task_error':
      case 'extension_error':
        attributes.extension = info.extension;
        attributes['task.id'] = info.task?.id;
        break;
      case 'host_error':
        attributes['task.id'] = info.task?.id;
        break;
    }
    try {
      recordReport(info.kind);
      if (context !== undefined) spanEvent(context, 'pi.durable.report', attributes);
    } catch {
      // Dropped: see above.
    }
  };
}

/**
 * The host clock, falling back to `Date.now` when it throws: a broken clock must not stop commits. The first throw is
 * reported; the clock is read in every task change, so later ones are not.
 */
export function safeNow(
  now: (() => number) | undefined,
  report: (error: unknown, info: ReportInfo) => void,
): () => number {
  if (now === undefined) return Date.now;
  let reported = false;
  return () => {
    try {
      return now();
    } catch (error) {
      // Set first: a report handler that reads the clock again must not report again.
      if (!reported) {
        reported = true;
        report(error, { kind: 'host_error', callback: 'now' });
      }
      return Date.now();
    }
  };
}

/**
 * Invocation-bound handle for tasks and tools. Every operation, and every operation of a submission it returns, first
 * checks the invocation and runs under its signal, so it rejects once the invocation ends; admitted work stays durable.
 */
function boundConversation(
  id: ConversationId,
  binding: InvocationBinding,
  submissions: Submissions,
  tasks: TaskScheduler,
): ConversationHandle {
  const bind = (context: Context): Context => withAbortSignal(binding.signal, context);
  const bound = <T>(operation: (context: Context) => Promise<T>) => {
    return async (context: Context): Promise<T> => {
      binding.check();
      return operation(bind(context));
    };
  };
  const submit = async (draft: SubmissionDraft, context: Context): Promise<Submission> => {
    binding.check();
    const submission = await submissions.submit(id, draft, bind(context));
    return {
      id: submission.id,
      status: bound((callContext) => submission.status(callContext)),
      wait: bound((callContext) => submission.wait(callContext)),
      abort: bound((callContext) => submission.abort(callContext)),
    };
  };
  return {
    id,
    submit,
    admit: async (tx, draft) => {
      binding.check();
      // The caller's commit carries its own context, so the invocation's abort is checked here.
      binding.signal.throwIfAborted();
      return submissions.admit(tx, id, draft);
    },
    abort: async (context, options) => {
      binding.check();
      await tasks.abortConversation(id, options?.background === true, bind(context), options?.wait);
    },
    waitForIdle: bound((callContext) => tasks.waitForIdle(id, callContext)),
  };
}

/** Durable agent harness over one Session. */
export type Harness = HarnessType;

export const Harness = {
  /** Open a Harness over storage. The registry may keep changing while the Harness runs. */
  async open<Tool extends ToolRegistration>(
    storage: Storage,
    options: HarnessOptions<Tool>,
    context: Context,
  ): Promise<Harness> {
    context.abortSignal?.throwIfAborted();
    const snapshot = options.registry.snapshot();
    const missing = BUILTIN_TASKS.filter((task) => snapshot.task(task.definition.name) === undefined);
    if (missing.length > 0) {
      const names = missing.map((task) => task.definition.name).join(', ');
      throw new Error(`Registry lacks built-in tasks ${names}; create it with createRegistry()`);
    }
    const harness = new HarnessImpl(storage, options, context);
    try {
      await harness.openTasks(context);
    } catch (error) {
      // The caller's context may be what failed open: close without it, and rethrow the open error.
      // A failing Storage close fails the Session, which reports it.
      await harness.close(withoutAbortSignal(context)).catch(() => {});
      throw error;
    }
    return harness;
  },
};
