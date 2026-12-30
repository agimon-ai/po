import { queuedBytes, CompactionTask, LiveDoc, InboxDoc, ProviderDoc, AgentDoc } from '@agimon-ai/po-agent';
import type { Context } from '@agimon-ai/po-contract/context';
import { AgentLockDoc, FastModeDoc, SessionIdentityDoc, SessionMetadataDoc } from '@agimon-ai/po-persist';
import { Deferred, Exit } from 'effect';

import type { PoBoundaryFailure } from '../dataTypes/effectBoundaryErrors';
import { poBoundaryFailure, runPoBoundaryPromise } from '../schemas/effectBoundary';
import { initializeDurableNavigation } from '../services/durableNavigation';
import { heldRequestId, stopHoldActive, type HeldQueue } from '../services/durableQueue';
import { HeldQueueDoc } from '../services/durableQueue/docs';
import type { DirectHarnessLifecycle, HarnessEvent } from '../types/server/directHarnessRuntime';
import { settingsMismatch } from './directHarnessRuntimeDispatch';
import { fromContent, humanInputSender, inboxInputs, isMachineMessage } from './directHarnessRuntimeHelpers';
import type { LaneRuntimeScope } from './directHarnessRuntimeScope';
import { generationContext } from './generationGate';

export const createReadRecord =
  <TContext extends object | undefined>(scope: LaneRuntimeScope<TContext>) =>
  async (): Promise<HeldQueue> =>
    scope.attached
      ? structuredClone(scope.laneRecord)
      : (JSON.parse(
          (await scope.harness.snapshot(HeldQueueDoc, scope.context))?.json ??
            '{"revision":0,"paused":false,"held":[]}',
        ) as HeldQueue);
export const createChangeRecord =
  <TContext extends object | undefined>(scope: LaneRuntimeScope<TContext>) =>
  async <T>(change: (record: HeldQueue, tx?: import('@agimon-ai/po-agent').Tx) => T): Promise<T> => {
    if (scope.attached) {
      const record = structuredClone(scope.laneRecord);
      const result = change(record);
      record.revision++;
      scope.laneRecord = record;
      return result;
    }
    return scope.writable(() =>
      scope.harness.commit(async (tx) => {
        const doc = await tx.doc(HeldQueueDoc);
        const record = JSON.parse(doc.json) as HeldQueue;
        const result = change(record, tx);
        record.revision++;
        doc.json = JSON.stringify(record);
        return result;
      }, scope.context),
    );
  };
export const createTrackReleaseAdmission =
  <TContext extends object | undefined>(scope: LaneRuntimeScope<TContext>) =>
  <A extends unknown[], R>(admit: (...args: A) => Promise<R>) =>
  async (...args: A): Promise<R> => {
    scope.admissionRevision++;
    scope.releaseAdmissions++;
    try {
      return await admit(...args);
    } finally {
      scope.releaseAdmissions--;
      scope.admissionRevision++;
    }
  };
export const createGuardUserAdmission =
  <TContext extends object | undefined>(scope: LaneRuntimeScope<TContext>) =>
  () => {
    if (scope.userAdmission) throw new Error('A user interruption is already being admitted');
  };
export const createNativeExecution =
  <TContext extends object | undefined>(scope: LaneRuntimeScope<TContext>) =>
  async () => {
    const inspected = await scope.harness.inspect(scope.context);
    const live = await scope.harness.snapshot(LiveDoc, scope.conversation.id, scope.context);
    const task = inspected.tasks.find(
      ({ record }) =>
        record.conversationId === scope.conversation.id &&
        !record.background &&
        record.kind === CompactionTask.definition.name,
    );
    return live?.run
      ? {
          id: live.run.runId ?? 'legacy-unidentified',
          kind: 'run' as const,
          status:
            live.run.runId && (await scope.readRecord()).abortOperationId === live.run.runId
              ? ('aborting' as const)
              : ('open' as const),
        }
      : task
        ? {
            id: String(task.record.id),
            kind: 'compaction' as const,
            status: task.record.abortRequested ? ('aborting' as const) : ('open' as const),
          }
        : null;
  };
export const createExecution =
  <TContext extends object | undefined>(scope: LaneRuntimeScope<TContext>) =>
  async () =>
    (await scope.nativeExecution()) ??
    (scope.external
      ? { id: scope.external, kind: 'navigation' as const, status: 'open' as const }
      : scope.settling
        ? { id: scope.settling, kind: 'run' as const, status: 'open' as const }
        : null);
export const createClearSettledAbort =
  <TContext extends object | undefined>(scope: LaneRuntimeScope<TContext>) =>
  async (expectedId?: string) => {
    if (scope.state.disposed || scope.disposePromise || scope.settling) return false;
    const record = await scope.readRecord();
    if (record.paused || !record.abortOperationId) return false;
    if (expectedId !== undefined && record.abortOperationId !== expectedId) return false;
    if ((await scope.nativeExecution())?.id === record.abortOperationId) return false;
    return scope.changeRecord((currentRecord) => {
      if (currentRecord.paused || currentRecord.abortOperationId !== record.abortOperationId) return false;
      delete currentRecord.abortOperationId;
      return true;
    });
  };
export const createRunAtToolBoundary =
  <TContext extends object | undefined>(scope: LaneRuntimeScope<TContext>) =>
  <T>(callback: () => Promise<T>): Promise<T> => {
    if (scope.state.disposed || scope.disposePromise) return Promise.reject(new Error('Direct harness is disposed'));
    const deferred = Deferred.makeUnsafe<T, PoBoundaryFailure>();
    const pending = {
      async run() {
        try {
          Deferred.doneUnsafe(deferred, Exit.succeed(await callback()));
        } catch (error) {
          Deferred.doneUnsafe(deferred, Exit.fail(poBoundaryFailure(error)));
        }
      },
      reject: (error: unknown) => {
        Deferred.doneUnsafe(deferred, Exit.fail(poBoundaryFailure(error)));
      },
    };
    // Enqueue before checking activity so a concurrent boundary cannot miss this work.
    scope.toolBoundaryQueue.push(pending);
    void scope
      .nativeExecution()
      .then(async (active) => {
        if (!active && !scope.external) await scope.flushToolBoundary();
      })
      .catch((error) => {
        const index = scope.toolBoundaryQueue.indexOf(pending);
        if (index !== -1) {
          scope.toolBoundaryQueue.splice(index, 1);
          pending.reject(error);
        } else scope.emit({ type: 'error', code: 'tool_boundary', error: String(error) });
      });
    return runPoBoundaryPromise(Deferred.await(deferred));
  };
export const createReadLifecycle =
  <TContext extends object | undefined>(scope: LaneRuntimeScope<TContext>) =>
  async (): Promise<DirectHarnessLifecycle> => {
    const record = await scope.readRecord();
    const inbox = await scope.harness.snapshot(InboxDoc, scope.conversation.id, scope.context);
    // A held input handed to pi.inbox stays visible under its held ID until a boundary places it.
    const handedOff: DirectHarnessLifecycle['queue'] = [];
    // A steer sent during a run waits in pi.inbox; clients show it at once, then swap in its placed entry.
    const steers: NonNullable<DirectHarnessLifecycle['steers']> = [];
    for (const { item, requestId } of await inboxInputs(scope.storage.storage, inbox?.items ?? [], scope.context)) {
      if (!requestId?.startsWith(heldRequestId(''))) {
        if (
          item.mode === 'steer' &&
          (item.placementGuard === undefined || item.placementGuard.startsWith('operator:')) &&
          !(requestId !== undefined && scope.internalDeliveries.has(requestId)) &&
          // A runtime custom message (a runner or codemode completion) is not something a person said, even
          // before its request ID reaches internalDeliveries; only host-admitted human input reads as a steer.
          !isMachineMessage(item.entry?.data)
        ) {
          const sender = humanInputSender(item.entry?.data);
          steers.push({
            id: String(item.id),
            ...fromContent(item.content, item.entry?.data),
            ...(sender ? { sender } : {}),
          });
        }
        continue;
      }
      handedOff.push({
        id: requestId.slice(heldRequestId('').length),
        ...fromContent(item.content, item.entry?.data),
        delivery: item.mode,
        scheduling: 'automatic',
        disposition: 'handoff',
      });
    }
    const heldMessageCount = record.held.filter(
      (q) => !q.cohort || q.cohort.conversationId === scope.conversation.id,
    ).length;
    const holdReason = scope.switchGate
      ? scope.switchGate.owner === undefined
        ? 'switch_failed'
        : 'switch_pending'
      : stopHoldActive(record)
        ? 'stopped'
        : record.paused
          ? 'paused'
          : undefined;
    const operation = await scope.execution();
    return {
      ...(holdReason ? { holdReason, heldMessageCount } : {}),
      revision: record.revision,
      paused: record.paused,
      queue: [
        ...handedOff,
        ...record.held
          .filter((item) => item.explicitQueue)
          .map(
            ({ explicitQueue: _q, message: _m, entry: _e, metadata: _x, placementGuard: _g, cohort: _c, ...item }) => ({
              ...item,
              ...(settingsMismatch(scope, item.displayedRevisions) ? { settingsMismatch: true } : {}),
              disposition: 'pending' as const,
            }),
          ),
      ],
      operation,
      ...(operation && operation.id === scope.settling && scope.settlementHook
        ? { settlementHook: scope.settlementHook.name }
        : {}),
      // Omitted when empty so idle snapshots keep their exact shape.
      ...(steers.length ? { steers } : {}),
    };
  };
export const createPublish =
  <TContext extends object | undefined>(scope: LaneRuntimeScope<TContext>) =>
  () => {
    // Every lane release publishes, so waiting external operations recheck now rather than at their next poll.
    scope.laneEpoch++;
    for (const wake of scope.laneWaiters) wake();
    scope.laneWaiters.clear();
    const run = scope.publishChain.then(async () => {
      const lifecycle = await scope.readLifecycle();
      scope.emit({ type: 'lifecycle_update', lifecycle });
      return lifecycle;
    });
    // Serialize publications even after failure. The caller receives the original rejection below.
    scope.publishChain = Promise.allSettled([run]);
    return run;
  };
export const estimateEventBytes = (event: HarnessEvent): number => {
  try {
    return queuedBytes(event);
  } catch {
    return 256;
  }
};
export const createHandleQueueOverload =
  <TContext extends object | undefined>(scope: LaneRuntimeScope<TContext>) =>
  (queueName: 'extension_updates' | 'conversation_events', depth: number, estimatedBytes: number) => {
    if (scope.queueOverloaded) return;
    scope.queueOverloaded = true;
    scope.emit({
      type: 'handler_error',
      error: `Extension delivery queue '${queueName}' exceeded overload ceiling (depth=${depth}, bytes=${estimatedBytes}); aborting active turn.`,
    });
    try {
      scope.options.onQueueDiagnostics?.({
        queue: queueName,
        outcome: 'overloaded',
        depth,
        max_depth: Math.max(scope.peakUpdateDepth, depth),
        estimated_bytes: estimatedBytes,
        max_estimated_bytes: Math.max(scope.peakUpdateBytes, estimatedBytes),
        duration_ms: scope.updateDrainStarted > 0 ? Date.now() - scope.updateDrainStarted : 0,
      });
    } catch (error) {
      // Diagnostics must not prevent overload abort; report and continue.
      scope.emit({ type: 'handler_error', error: String(error) });
    }
    void scope.abort().catch((error: unknown) => scope.emit({ type: 'handler_error', error: String(error) }));
  };
export const createEnqueueDelivery = <TContext extends object | undefined>(scope: LaneRuntimeScope<TContext>) => {
  type Delivery = { event: HarnessEvent; eventContext: Context; bytes: number };
  let tail: Delivery | undefined;
  let tailChain: Promise<void> | undefined;
  let delivering = false;
  const deliver = async (item: Delivery) => {
    if (tail === item) tail = undefined;
    delivering = true;
    try {
      await scope.deliver(item.event, item.eventContext);
    } finally {
      delivering = false;
      scope.totalQueuedDepth--;
      scope.queueBudget.used -= item.bytes;
      if (scope.totalQueuedDepth === 0) scope.queueOverloaded = false;
      if (item.event.type === 'message_update') {
        scope.updateDepth--;
        scope.updateBytes -= item.bytes;
        if (scope.updateDepth === 0) {
          if (scope.options.onQueueDiagnostics) {
            try {
              scope.options.onQueueDiagnostics({
                queue: 'extension_updates',
                outcome: 'drained',
                depth: scope.updateDepth,
                max_depth: scope.peakUpdateDepth,
                estimated_bytes: scope.updateBytes,
                max_estimated_bytes: scope.peakUpdateBytes,
                duration_ms: Date.now() - scope.updateDrainStarted,
              });
            } catch (error) {
              // Diagnostics must never interrupt ordered extension delivery; report and continue.
              scope.emit({ type: 'handler_error', error: String(error) });
            }
          }
          scope.peakUpdateDepth = 0;
          scope.peakUpdateBytes = 0;
        }
      }
    }
  };
  return (
    event: HarnessEvent,
    eventContext: Context,
    bytes = scope.estimateEventBytes(event),
  ): void | Promise<void> => {
    // Tool updates contain the complete current output. Never coalesce across an ordered control or a message delta.
    if (
      event.type === 'tool_execution_update' &&
      tail?.event.type === event.type &&
      tail.event.toolCallId === event.toolCallId &&
      tailChain === scope.eventsSettled &&
      scope.queueBudget.used - tail.bytes + bytes <= scope.maxExtensionQueueBytes
    ) {
      scope.queueBudget.used += bytes - tail.bytes;
      Object.assign(tail, { event, eventContext, bytes });
      return;
    }
    const depth = scope.totalQueuedDepth + 1;
    const total = scope.queueBudget.used + bytes;
    if (depth > scope.maxExtensionQueueDepth || total > scope.maxExtensionQueueBytes) {
      // A single commit can project a large message into start, entry and end before a listener has even run.
      if (delivering) scope.handleQueueOverload('extension_updates', depth, total);
      // The serial control reader waits here instead of accumulating more promises. Even a single oversized
      // required event is delivered in order without admitting it to the backlog.
      scope.eventsSettled = scope.eventsSettled.then(() => scope.deliver(event, eventContext));
      return scope.eventsSettled;
    }
    scope.totalQueuedDepth = depth;
    scope.queueBudget.used = total;
    if (event.type === 'message_update') {
      if (scope.updateDepth++ === 0) scope.updateDrainStarted = Date.now();
      scope.updateBytes += bytes;
      scope.peakUpdateDepth = Math.max(scope.peakUpdateDepth, scope.updateDepth);
      scope.peakUpdateBytes = Math.max(scope.peakUpdateBytes, scope.updateBytes);
    }
    const item = { event, eventContext, bytes };
    tail = item;
    scope.eventsSettled = scope.eventsSettled.then(() => deliver(item));
    tailChain = scope.eventsSettled;
  };
};
export const createDeliver =
  <TContext extends object | undefined>(scope: LaneRuntimeScope<TContext>) =>
  async (event: HarnessEvent, eventContext: Context) => {
    for (const listener of scope.eventListeners)
      try {
        // Ordered events, including run_end, can outlive the request that published them.
        await generationContext.run(undefined, () => listener(event, eventContext));
      } catch (error) {
        scope.emit({ type: 'handler_error', error: String(error) });
      }
  };
/** Opens or attaches the lane's conversation and restores its stored session state. */
export const openLaneConversation = async <TContext extends object | undefined>(scope: LaneRuntimeScope<TContext>) => {
  const attached = scope.attached;
  if (attached) {
    const { conversation } = attached;
    scope.conversation = conversation;
    // Provider identity is initialized before configuring a legacy conversation so its first request cannot route as main.
    const stored = await scope.harness.snapshot(ProviderDoc, scope.conversation.id, scope.context);
    const providerId =
      stored?.sessionId ??
      (await scope.writable(() =>
        scope.conversation.commit(async (tx) => (await tx.doc(ProviderDoc, conversation.id)).sessionId, scope.context),
      ));
    if (attached.ownerClosing()) throw new Error('Cannot open a lane on a closing harness');
    if (scope.laneProviderSessions.get(providerId)) throw new Error('Provider lane is already attached');
    const token = {},
      files = scope.environment;
    const unbind = files && scope.options.bindProviderSession?.(providerId, files, token);
    if (unbind) scope.providerSessionId = providerId;
    let pending: Promise<void> | undefined;
    const binding = {
      state: scope.state,
      observePayload: scope.options.observePayload,
      requestToken: unbind ? token : undefined,
      get retiring() {
        return pending !== undefined;
      },
      release(this: void) {
        return (pending ??= Promise.resolve()
          .then(async () => {
            try {
              await unbind?.();
            } finally {
              await files?.cleanup(scope.context);
            }
          })
          .finally(() => scope.laneProviderSessions.set(providerId, null)));
      },
    };
    scope.laneProviderSessions.set(providerId, binding);
    scope.releaseProviderSession = binding.release;
    await scope.readTranscriptOrder(scope.context);
    scope.install();
    if (!scope.options.sessionId) throw new Error('A lane requires its session identity.');
    scope.sessionId = scope.options.sessionId;
    scope.state.sessionId = scope.sessionId;
    await scope.writable(() =>
      scope.conversation.configure(
        {
          extensions: [{ name: scope.extensionName }],
          tools: scope.offeredTools(),
          modelTools: null,
          instructions: null,
          cwd: scope.options.cwd,
          ...(scope.options.model
            ? { model: { provider: scope.options.model.provider, modelId: scope.options.model.id } }
            : {}),
          ...(scope.options.thinkingLevel ? { thinkingLevel: scope.options.thinkingLevel } : {}),
        },
        scope.context,
      ),
    );
    if (attached.ownerClosing()) throw new Error('Cannot open a lane on a closing harness');
  } else {
    const initialModel = scope.options.model ?? scope.models.getModels()[0];
    const root = await scope.harness.root(scope.context, {
      agent: {
        cwd: scope.options.cwd,
        ...(initialModel ? { model: { provider: initialModel.provider, modelId: initialModel.id } } : {}),
        ...(scope.options.thinkingLevel ? { thinkingLevel: scope.options.thinkingLevel } : {}),
      },
    });
    const activeId = await initializeDurableNavigation(scope.harness, root.id, scope.context);
    scope.conversation = (await scope.harness.conversation(activeId, scope.context))!;
    await scope.readTranscriptOrder(scope.context);
    scope.install();
    const storedAgent = await scope.harness.snapshot(AgentDoc, scope.conversation.id, scope.context);
    await scope.conversation.configure(
      {
        ...(!storedAgent?.model && initialModel
          ? { model: { provider: initialModel.provider, modelId: initialModel.id } }
          : {}),
        ...(!storedAgent?.thinkingLevel && scope.options.thinkingLevel
          ? { thinkingLevel: scope.options.thinkingLevel }
          : {}),
        tools: scope.offeredTools(),
      },
      scope.context,
    );
    const storedFastMode = await scope.harness.snapshot(FastModeDoc, scope.context);
    scope.state.fastMode = storedFastMode?.enabled ?? scope.options.initialFastMode ?? false;
    const storedAgentLock = await scope.harness.snapshot(AgentLockDoc, scope.context);
    scope.state.agentLocked = storedAgentLock?.locked ?? scope.options.initialAgentLocked ?? false;
    const storedIdentity = await scope.harness.snapshot(SessionIdentityDoc, scope.context);
    const mainSessionId = storedIdentity?.id || scope.options.sessionId || crypto.randomUUID();
    scope.sessionId = mainSessionId;
    scope.state.sessionId = scope.sessionId;
    const token = {};
    scope.releaseProviderSession = scope.options.bindProviderSession?.(mainSessionId, scope.environment!, token);
    if (scope.releaseProviderSession) {
      scope.state.providerSessionToken = token;
      scope.providerSessionId = mainSessionId;
    }
    const lane = scope.conversation;
    await scope.writable(() =>
      scope.harness.commit(async (tx) => {
        const identity = await tx.doc(SessionIdentityDoc);
        if (!identity.id) {
          identity.id = mainSessionId;
          identity.createdAt = Date.now();
          identity.parentSessionId = scope.options.parentSessionId ?? '';
        }
        if (!storedAgentLock && scope.options.initialAgentLocked !== undefined)
          (await tx.doc(AgentLockDoc)).locked = scope.state.agentLocked;
        if (!storedFastMode) {
          (await tx.doc(FastModeDoc)).enabled = scope.state.fastMode;
          if (scope.options.initialFastMode !== undefined)
            await tx.appendEntry(lane.id, {
              kind: 'po.fast-mode',
              data: { version: 1, enabled: scope.state.fastMode, sessionId: mainSessionId },
            });
        }
        const metadata = await tx.doc(SessionMetadataDoc);
        // The session storage stamps the identity when it opens a new journal, so a new session is told by its
        // metadata: nothing has set its workspace root yet. Its name is kept there, where history, a resume and a
        // sandbox handoff read it; a reopened session keeps the name it has, renamed or not.
        const fresh = metadata.workspaceRoot === '';
        metadata.workspaceRoot ||= scope.options.cwd;
        if (scope.options.lane !== undefined) metadata.laneName = scope.options.lane;
        if (fresh && scope.options.sessionName !== undefined) metadata.name = scope.options.sessionName;
      }, scope.context),
    );
  }
};
