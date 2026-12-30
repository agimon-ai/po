import { Harness, createRegistry, type SubmissionId } from '@agimon-ai/po-agent';
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-contract/context';
import { createModels, type MutableModels, type Message, type Provider } from '@earendil-works/pi-ai';
import { Deferred, Exit } from 'effect';

import { HARNESS_RETENTION, PO_HOST_EXTENSION } from '../constants/harness';
import { runPoBoundaryPromise } from '../schemas/effectBoundary';
import type { HumanActor } from '../schemas/humanIdentity';
import type { PoSessionStorage } from '../schemas/platform';
import type { JsonValue } from '../schemas/sessionProtocol';
import { createMetadataIndex } from '../services/durableMetadataIndex';
import { PersistedIdSet } from '../services/durableQueue/terminatingCalls';
import { createResumeSnapshots } from '../services/durableResumeSnapshots';
import { SubagentsExtension } from '../services/durableSubagents';
import { createModelDispatch } from '../services/modelDispatch';
import { createProviderImageFitter } from '../services/providerImages';
import type {
  DirectHarnessRuntime,
  DirectHarnessRuntimeOptions,
  DirectHarnessFrame,
  DirectHarnessEventListener,
} from '../types/server/directHarnessRuntime';
import {
  createSettleSubmittedPrompt,
  createAdmit,
  createAbort,
  createInterrupt,
  createRecover,
  createAdmissionBusy,
} from './directHarnessRuntimeAdmission';
import { createAdmitUser, createSubmitUserPrompt } from './directHarnessRuntimeAdmissionUser';
import { createAttach } from './directHarnessRuntimeAttach';
import { createLaneRuntimeControls } from './directHarnessRuntimeControls';
import {
  createReconcileInternal,
  createReconcile,
  createSubmitInput,
  createCanPromoteCohort,
  createPromoteCohort,
  createDispatch,
} from './directHarnessRuntimeDispatch';
import { createHumanEntry, createEnqueue, createQueued } from './directHarnessRuntimeDispatchQueue';
import { bindDurableLaneState, createFlushNextTurn } from './directHarnessRuntimeDurable';
import { createLaneRuntimeHandle, createRemoveQueued } from './directHarnessRuntimeHandle';
import {
  asHarnessError,
  laneExtensionName,
  thrownToolFailure,
  type InternalDeliveryRecord,
  type LaneAttachment,
} from './directHarnessRuntimeHelpers';
import { createInstall } from './directHarnessRuntimeInstall';
import {
  createReadRecord,
  createChangeRecord,
  createTrackReleaseAdmission,
  createGuardUserAdmission,
  createNativeExecution,
  createExecution,
  createClearSettledAbort,
  createRunAtToolBoundary,
  createReadLifecycle,
  createPublish,
  estimateEventBytes,
  createHandleQueueOverload,
  createEnqueueDelivery,
  createDeliver,
  openLaneConversation,
} from './directHarnessRuntimeLifecycle';
import { createLaneRuntimeOperations, createRunExternalOperation } from './directHarnessRuntimeOperations';
import { operatorReceipts } from './directHarnessRuntimeReceipts';
import type { LaneRuntimeScope, ObservedCompactionMeta, OperationPromptResolver } from './directHarnessRuntimeScope';
import {
  createAppendEntry,
  restoreCustomContextMessages,
  createReadEntries,
  createGetContextUsage,
  createGetSessionStats,
  createGetSessionUsage,
  createDispose,
  createRecordUsage,
  createCommitCheckpointMessage,
  createAppendMessage,
  createAppendMessageOnce,
  createMainOnly,
  createStartManualCompaction,
} from './directHarnessRuntimeSession';
import {
  createRecordCompactionMeta,
  isSubstantiveCompactionEntry,
  createHasSubstantiveManualCompactionContent,
  createAssertUnlocked,
  createFlushToolBoundary,
  createEmit,
  createWritable,
  operationGrantKey,
  createOperationAuthority,
  createResolveToolContext,
  createNativeTool,
  inShownOrder,
  createInOfferedOrder,
  createOfferedTools,
  createReadTranscriptOrder,
  createListedSections,
  createRenderPrompt,
} from './directHarnessRuntimeTools';
import { agentWakeOptions } from './directHarnessRuntimeWake';
import { generationContext } from './generationGate';
import { prepareSessionParticipation } from './sessionParticipation';

export {
  projectDurableConversationEntries,
  promptForAssistantText,
  safeModelErrorMessage,
  thrownToolFailure,
} from './directHarnessRuntimeHelpers';

export function createDirectHarnessRuntime<TContext extends object | undefined = object | undefined>(
  options: DirectHarnessRuntimeOptions<TContext>,
): Promise<DirectHarnessRuntime<TContext>> {
  return createLaneRuntime(options, undefined);
}

/** The main lane opens its Harness; a further lane runs on the main lane's Harness as one more conversation. */
async function createLaneRuntime<TContext extends object | undefined>(
  options: DirectHarnessRuntimeOptions<TContext>,
  attached: LaneAttachment | undefined,
): Promise<DirectHarnessRuntime<TContext>> {
  if (options.initialFastMode !== undefined && typeof options.initialFastMode !== 'boolean')
    throw new Error('Initial Fast mode must be a boolean.');
  if (options.initialAgentLocked !== undefined && typeof options.initialAgentLocked !== 'boolean')
    throw new Error('Initial agent lock must be a boolean.');
  const platform = options.platform;
  const context = options.context ?? BACKGROUND_CONTEXT;
  if (options.session && !options.durableStorage)
    throw new Error('A durable Session injection requires its raw durableStorage');
  const storage: PoSessionStorage =
    attached?.storage ??
    (options.durableStorage
      ? { storage: options.durableStorage, assertWritable() {}, release: async () => {} }
      : await platform.sessions.open(
          { sessionId: options.sessionId, parentSessionId: options.parentSessionId, existing: options.resume },
          context,
        ));
  // Every tagged write must flow through this wrapped storage so the metadata index stays complete.
  const projection = attached
    ? { storage: storage.storage, snapshots: attached.snapshots, metadataIndex: attached.metadataIndex }
    : (() => {
        const resume = createResumeSnapshots(storage.storage);
        const indexed = createMetadataIndex(resume.storage);
        return { storage: indexed.storage, snapshots: resume.snapshots, metadataIndex: indexed.metadataIndex };
      })();
  const snapshotValidators = new Map<
    string,
    { schemaId: string; accepts: (data: unknown) => boolean; dispose(): void }
  >();
  let startupHarness: Harness | undefined;
  let startupEnvironment: ReturnType<typeof platform.env> | undefined;
  const scope = {
    options,
    attached,
    context,
    platform,
    storage,
    projection,
    snapshotValidators,
    createLaneRuntime,
  } as LaneRuntimeScope<TContext>;
  try {
    const participation = await prepareSessionParticipation(storage, options.sessionId, platform.telemetry);
    if (participation) {
      options = { ...options, ...participation.hooks };
      scope.options = options;
    }
    scope.registry = attached?.registry ?? createRegistry();
    scope.environment = !attached || options.bindProviderSession ? platform.env(options.cwd) : undefined;
    startupEnvironment = scope.environment;
    scope.laneProviderSessions = attached?.laneProviderSessions ?? new Map();
    scope.manualCompaction = attached?.manualCompaction ?? {};
    scope.extensionName = attached ? laneExtensionName(attached.conversation.id) : PO_HOST_EXTENSION;
    scope.fitProviderImages = createProviderImageFitter();
    scope.terminatingCalls = new PersistedIdSet();
    // pi-durable 1.5 views show the model's arguments; the host hooks' rewrite is only in the tool task's checkpoint.
    scope.hookedArgs = new Map<string, Record<string, JsonValue>>();
    // Set when a tool throws, read once by afterTool, so a thrown failure still reaches hooks with a category.
    scope.thrownFailures = new Map<string, ReturnType<typeof thrownToolFailure>>();
    scope.compactionMetaByTaskId = new Map<string, ObservedCompactionMeta>();
    scope.recordCompactionMeta = createRecordCompactionMeta(scope);
    scope.isSubstantiveCompactionEntry = isSubstantiveCompactionEntry;
    scope.hasSubstantiveManualCompactionContent = createHasSubstantiveManualCompactionContent(scope);
    scope.assertUnlocked = createAssertUnlocked(scope);
    scope.resources = options.resources ?? {};
    scope.tools = options.tools ?? [];
    scope.state = {
      disposed: false,
      quarantined: false,
      failure: undefined,
      preparationFailure: undefined,
      fastMode: false,
      agentLocked: false,
      activeNames: new Set(options.activeToolNames ?? scope.tools.map((t) => t.name)),
      requests: new WeakMap(),
      sessionId: undefined,
    };
    scope.receipts = operatorReceipts((error) => scope.emit({ type: 'handler_error', error: String(error) }));
    scope.inputAuthorities = new Map([['operator', scope.receipts.authorized]]);
    scope.settings = {
      canPlaceInput(guard) {
        const split = guard.indexOf(':');
        if (split <= 0) return false;
        try {
          return scope.inputAuthorities.get(guard.slice(0, split))?.(guard.slice(split + 1)) === true;
        } catch {
          scope.emit({ type: 'error', code: 'input_authority', error: 'Input authority check failed' });
          return false;
        }
      },
      // Lanes select their own extension, so a conversation without a selection gets the main lane's alone.
      extensions: [{ name: PO_HOST_EXTENSION }],
      ...HARNESS_RETENTION,
      stream: options.streamOptions,
      retry: options.retry,
      compaction: options.compaction,
      toolExecution: options.toolExecution,
      steeringMode: options.steeringMode,
      followUpMode: options.followUpMode,
    };
    scope.listeners = new Set<(frame: DirectHarnessFrame) => void>();
    scope.eventListeners = new Set<DirectHarnessEventListener>();
    scope.checkpointBoundaries = new Set<{
      active: boolean;
      callback: Parameters<NonNullable<DirectHarnessRuntime['registerCheckpointBoundary']>>[0];
    }>();
    scope.toolBoundaryQueue = [];
    scope.flushToolBoundary = createFlushToolBoundary(scope);
    scope.emit = createEmit(scope);
    scope.writable = createWritable(scope);
    if (options.models) scope.sourceModels = options.models;
    else {
      if (!options.providers?.length) throw new Error('Direct harness requires Models or a Provider');
      scope.sourceModels = createModels(options.credentials ? { credentials: options.credentials } : undefined);
    }
    for (const provider of options.providers ?? []) {
      const mutable = scope.sourceModels as Partial<MutableModels> & {
        registerNativeProvider?: (provider: Provider) => void;
      };
      const register =
        mutable.setProvider?.bind(scope.sourceModels) ?? mutable.registerNativeProvider?.bind(scope.sourceModels);
      if (!register) throw new Error('Models registry cannot register providers');
      register(provider);
    }
    scope.operationModelPrompt = options.operationModelPrompt;
    scope.executionGrants = new Map();
    scope.operationGrants = new Map<string, { submissionId: SubmissionId; resolve: OperationPromptResolver }>();
    scope.operationGrantKey = operationGrantKey;
    scope.operationAuthority = createOperationAuthority(scope);
    scope.toolMembers = new WeakMap<AbortSignal, () => Promise<Extract<HumanActor, { kind: 'member' }>>>();
    scope.preparedRequests = new WeakMap<Message, () => Promise<void>>();
    scope.models = createModelDispatch(scope.sourceModels, {
      state: scope.state,
      laneProviderSessions: scope.laneProviderSessions,
      guardModelRequest: options.guardModelRequest,
      bindDispatch: options.bindDispatch,
      ...(options.onModelOutcome ? { onModelOutcome: options.onModelOutcome } : {}),
      beforePayload: options.beforePayload,
      observePayload: options.observePayload,
      authorizeRequest: scope.operationModelPrompt
        ? (method, request) => {
            const tail = (request as { messages?: Message[] } | undefined)?.messages?.at(-1);
            const authorize = method === 'streamSimple' && tail && scope.preparedRequests.get(tail);
            if (!authorize) throw new Error('Verified operation actor unavailable.');
            scope.preparedRequests.delete(tail!);
            return authorize;
          }
        : undefined,
      context,
    });
    scope.resolveToolContext = createResolveToolContext(scope);
    scope.nativeTool = createNativeTool(scope);
    // pi-durable keeps the tools and sections a transcript already offers in place and appends new ones; a request that
    // would reorder them resends every one. So each keeps the place the main transcript gave it and a new one follows.
    // A tool whose declaration changed counts as new: pi-durable removes and re-adds it, so it must follow too.
    // Both are what the last main request committed, read back from the transcript when it opens.
    scope.offered = [];
    scope.shownOrder = [];
    scope.inShownOrder = inShownOrder;
    scope.inOfferedOrder = createInOfferedOrder(scope);
    scope.offeredTools = createOfferedTools(scope);
    scope.readTranscriptOrder = createReadTranscriptOrder(scope);
    // Every section reads one render per generation: the first section builds it, the rest read it.
    // A section rendering without it (the first failed) throws too, so each keeps its shown text.
    // Text under a key the list missed shares the last, catch-all section rather than being dropped.
    scope.listedSections = createListedSections(scope);
    scope.renderPrompt = createRenderPrompt(scope);
    scope.install = createInstall(scope);
    if (!attached) {
      scope.install();
      scope.registry.install(SubagentsExtension);
    }
    scope.harness =
      attached?.harness ??
      (await Harness.open(
        projection.storage,
        {
          models: scope.models,
          runInTaskContext: (start) => generationContext.run(undefined, start),
          ...(options.awaitContextReady ? { awaitContextReady: options.awaitContextReady } : {}),
          tracer: platform.telemetry?.tracer,
          registry: scope.registry,
          // A function, not a getter: the Harness reads plain settings once at open, and manual compaction swaps them.
          settings: () => scope.settings,
          env: () => scope.environment,
          onInputLifecycle: (event) => scope.receipts.onInputLifecycle(event),
          onReport: (report) => scope.emit({ type: 'handler_error', error: String(report.error) }),
          ...agentWakeOptions(options.platform.agentWake, () => scope.harness),
        },
        context,
      ));
    if (!attached) startupHarness = scope.harness;
    await openLaneConversation(scope);
    scope.laneName = options.lane ?? 'main';
    const exited = Deferred.makeUnsafe<number>();
    scope.exited = runPoBoundaryPromise(Deferred.await(exited));
    scope.resolveExited = (code) => {
      Deferred.doneUnsafe(exited, Exit.succeed(code));
    };
    // A lane holds nothing: no operator pauses or queues a child's input, so its record stays in memory.
    scope.laneRecord = { revision: 0, paused: false, held: [] };
    scope.readRecord = createReadRecord(scope);
    scope.changeRecord = createChangeRecord(scope);
    // Fences asynchronous durable snapshots against admissions that start before their first await.
    scope.admissionRevision = 0;
    scope.releaseAdmissions = 0;
    scope.trackReleaseAdmission = createTrackReleaseAdmission(scope);
    scope.userAdmission = false;
    scope.promptAdmissions = 0;
    scope.userAdmissionSettled = Promise.resolve();
    scope.guardUserAdmission = createGuardUserAdmission(scope);
    scope.compactionAdmission = false;
    scope.nativeExecution = createNativeExecution(scope);
    scope.execution = createExecution(scope);
    scope.clearSettledAbort = createClearSettledAbort(scope);
    scope.runAtToolBoundary = createRunAtToolBoundary(scope);
    scope.readLifecycle = createReadLifecycle(scope);
    // Serialized so two same-revision frames (a steer, then its placement) cannot reach clients out of order.
    scope.publishChain = Promise.resolve();
    scope.publish = createPublish(scope);
    scope.laneEpoch = 0;
    scope.laneWaiters = new Set();
    scope.eventsSettled = Promise.resolve();
    scope.updateDepth = 0;
    scope.updateBytes = 0;
    scope.totalQueuedDepth = 0;
    scope.queueBudget = { used: 0 };
    scope.peakUpdateDepth = 0;
    scope.peakUpdateBytes = 0;
    scope.updateDrainStarted = 0;
    scope.queueOverloaded = false;
    scope.maxExtensionQueueDepth = options.maxExtensionQueueDepth ?? 4_096;
    scope.maxExtensionQueueBytes = options.maxExtensionQueueBytes ?? 8 * 1024 * 1024;
    scope.estimateEventBytes = estimateEventBytes;
    scope.handleQueueOverload = createHandleQueueOverload(scope);
    scope.enqueueDelivery = createEnqueueDelivery(scope);
    scope.settling = undefined;
    scope.promotingCohort = false;
    scope.stopAdmissions = 0;
    scope.admittingInternal = new Set<string>();
    scope.reconcilingInternal = new Map<string, Promise<void>>();
    scope.internalDelivery = new Map<SubmissionId, { done: Promise<void>; resolve: () => void }>();
    scope.deliveredInputs = new Set<SubmissionId>();
    scope.nextTurnMessages = [];
    scope.nextTurnMetadata = new Map();
    scope.deferredInternalCount = 0;
    scope.flushNextTurn = createFlushNextTurn(scope);
    scope.logicalLoopActive = false;
    // Hooks pair run_start and turn_end with the run_end that settles them, so all three carry one runId.
    scope.runEntryIds = new Map<string, Set<string>>();
    scope.toolResults = [];
    scope.deliver = createDeliver(scope);
    scope.attach = createAttach(scope);
    await scope.attach();
    scope.internalDeliveries = new Map<string, InternalDeliveryRecord>();
    // The main lane restores terminating calls, nextTurn messages and internal deliveries (plan P4).
    if (!attached) await bindDurableLaneState(scope);
    scope.reconcileInternal = createReconcileInternal(scope);
    scope.reconcile = createReconcile(scope);
    const submitInput = createSubmitInput(scope);
    scope.submitInput = async (...args) => {
      const caller = generationContext.current();
      if (caller?.kind !== 'request') return submitInput(...args);
      if (!caller.scope.active) throw new Error('The submitting request is no longer active.');
      // Native submission starts the lane before returning its receipt. The turn can
      // outlive that receipt and must acquire its own hook and resource leases.
      return generationContext.run(undefined, () => submitInput(...args));
    };
    scope.handingOff = new Set<string>();
    scope.canPromoteCohort = createCanPromoteCohort(scope);
    scope.promoteCohort = createPromoteCohort(scope);
    scope.dispatchRequested = false;
    // Unpaused, held inputs move to pi.inbox: paused leftovers at once, explicitly queued ones one run at a time.
    const dispatch = createDispatch(scope);
    // The lane drains queued inputs independently of the request that woke it.
    scope.dispatch = () => generationContext.run(undefined, dispatch);
    // Only this out-of-band actor can create an author marker. Display metadata is never proof.
    scope.humanEntry = createHumanEntry(scope);
    scope.enqueue = createEnqueue(scope);
    scope.queued = createQueued(scope);
    scope.dispatchCommand = async (...args) => scope.options.dispatchCommand?.(...args) ?? false;
    scope.settleSubmittedPrompt = createSettleSubmittedPrompt(scope);
    scope.admit = createAdmit(scope);
    scope.abort = createAbort(scope);
    scope.interrupt = createInterrupt(scope);
    scope.admitUser = createAdmitUser(scope);
    scope.submitUserPrompt = createSubmitUserPrompt(scope);
    scope.recover = createRecover(scope);
    scope.admissionBusy = createAdmissionBusy(scope);
    scope.runExternalOperation = createRunExternalOperation(scope);
    scope.appendEntry = createAppendEntry(scope);
    // Show custom messages in place of the user messages they put in model context, keeping native order.
    // A context reset's custom message stands for its whole contribution, retained tail included.
    scope.restoreCustomContextMessages = restoreCustomContextMessages;
    scope.readEntries = createReadEntries(scope);
    scope.getContextUsage = createGetContextUsage(scope);
    scope.getSessionStats = createGetSessionStats(scope);
    scope.getSessionUsage = createGetSessionUsage(scope);
    scope.dispose = createDispose(scope);
    scope.recordUsage = createRecordUsage(scope);
    scope.removeQueued = createRemoveQueued(scope);
    scope.commitCheckpointMessage = createCommitCheckpointMessage(scope);
    scope.appendMessage = createAppendMessage(scope);
    scope.appendMessageOnce = createAppendMessageOnce(scope);
    scope.mainOnly = createMainOnly(scope);
    scope.startManualCompaction = createStartManualCompaction(scope);
    scope.runtime = Object.assign(
      createLaneRuntimeHandle(scope),
      createLaneRuntimeOperations(scope),
      createLaneRuntimeControls(scope),
    );
    participation?.attach(scope.runtime);
    scope.runtime.submitPrompt = scope.trackReleaseAdmission(scope.runtime.submitPrompt.bind(scope.runtime));
    scope.runtime.submitWorkflowPrompt = scope.trackReleaseAdmission(
      scope.runtime.submitWorkflowPrompt.bind(scope.runtime),
    );
    scope.runtime.submitUserPrompt = scope.trackReleaseAdmission(scope.runtime.submitUserPrompt.bind(scope.runtime));
    scope.runtime.prompt = scope.trackReleaseAdmission(scope.runtime.prompt.bind(scope.runtime));
    scope.runtime.admitMessage = scope.trackReleaseAdmission(scope.runtime.admitMessage.bind(scope.runtime));
    scope.runtime.submitInternalMessage = scope.trackReleaseAdmission(
      scope.runtime.submitInternalMessage.bind(scope.runtime),
    );
    scope.runtime.appendMessage = scope.trackReleaseAdmission(scope.runtime.appendMessage.bind(scope.runtime));
    scope.runtime.steer = scope.trackReleaseAdmission(scope.runtime.steer.bind(scope.runtime));
    scope.runtime.followUp = scope.trackReleaseAdmission(scope.runtime.followUp.bind(scope.runtime));
    scope.runtime.nextRun = scope.trackReleaseAdmission(scope.runtime.nextRun.bind(scope.runtime));
    scope.runtime.enqueueAutomatic = scope.trackReleaseAdmission(scope.runtime.enqueueAutomatic.bind(scope.runtime));
    if (scope.runtime.confirmQueued)
      scope.runtime.confirmQueued = scope.trackReleaseAdmission(scope.runtime.confirmQueued.bind(scope.runtime));
    scope.runtime.promoteQueued = scope.trackReleaseAdmission(scope.runtime.promoteQueued.bind(scope.runtime));
    scope.runtime.resumeQueue = scope.trackReleaseAdmission(scope.runtime.resumeQueue.bind(scope.runtime));
    scope.runtime.admitResume = scope.trackReleaseAdmission(scope.runtime.admitResume.bind(scope.runtime));
    scope.runtime.resume = scope.trackReleaseAdmission(scope.runtime.resume.bind(scope.runtime));
    scope.runtime.compact = scope.trackReleaseAdmission(scope.runtime.compact.bind(scope.runtime));
    scope.runtime.runExternalOperation = scope.trackReleaseAdmission(
      scope.runtime.runExternalOperation.bind(scope.runtime),
    );
    if (participation && !attached) await participation.watchDrain(scope);
    return scope.runtime;
  } catch (error) {
    const failures: unknown[] = [error];
    const attempt = async (fn: () => Promise<unknown> | undefined) => {
      try {
        await fn();
      } catch (cleanupError) {
        failures.push(cleanupError);
      }
    };
    await attempt(() => scope.releaseProviderSession?.());
    // A lane borrows the main lane's storage, so its failed start leaves the storage to its owner.
    if (attached) {
      if (!scope.releaseProviderSession) await attempt(() => startupEnvironment?.cleanup(context));
      if (failures.length > 1) throw new AggregateError(failures, 'Lane startup and cleanup failed');
      throw asHarnessError(error);
    }
    await attempt(() => (startupHarness ? startupHarness.close(context) : storage.storage.close(context)));
    // The lease outlives a failed close so no second writer opens a file still being written.
    if (failures.length === 1) await attempt(() => storage.release(context));
    await attempt(() => startupEnvironment?.cleanup(context));
    if (failures.length > 1) throw new AggregateError(failures, 'Direct harness startup and cleanup failed');
    throw asHarnessError(error);
  }
}
export type { DirectHarnessRuntime, DirectHarnessRuntimeOptions } from '../types/server/directHarnessRuntime';
