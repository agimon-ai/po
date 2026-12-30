import { LiveDoc, normalizeEntryMetadata, type Submission } from '@agimon-ai/po-agent';
import { awaitWithContext, withAbortSignal } from '@agimon-ai/po-contract/context';
import { LabelsDoc } from '@agimon-ai/po-persist';
import { Deferred, Exit } from 'effect';

import { runPoBoundaryPromise } from '../schemas/effectBoundary';
import type { InputHoldAtAdmission } from '../schemas/headlessSession';
import { stageCohortInput, stopHoldActive, type HeldQueue } from '../services/durableQueue';
import { HeldQueueDoc } from '../services/durableQueue/docs';
import type { SessionSwitchReservation } from '../services/sessionSwitch/type';
import type { DirectHarnessRuntime, AgentMessage } from '../types/server/directHarnessRuntime';
import { requireAssistant as assertAssistantOn } from './agentSessionAccess';
import { compactionControls } from './directHarnessRuntimeCompaction';
import { settingsMismatch } from './directHarnessRuntimeDispatch';
import {
  PO_ENTRY_KIND,
  asHarnessError,
  json,
  laneExtensionName,
  text,
  type InternalDeliveryRecord,
} from './directHarnessRuntimeHelpers';
import { waitForLaneChange } from './directHarnessRuntimeOperations';
import { canDispatchAssistantInput } from './directHarnessRuntimeParticipation';
import { parkAssistantInputs, resumeControls } from './directHarnessRuntimeRecovery';
import type { LaneRuntimeScope } from './directHarnessRuntimeScope';
import { parkInbox } from './directHarnessRuntimeSettings';
import { endStopHold } from './directHarnessRuntimeStopHold';
import { toolOperationKey } from './generationGate';

const openSignal = () => {
  const deferred = Deferred.makeUnsafe<void>();
  return {
    promise: runPoBoundaryPromise(Deferred.await(deferred)),
    open: () => Deferred.doneUnsafe(deferred, Exit.void),
  };
};

export const createLaneRuntimeControls = <TContext extends object | undefined>(
  scope: LaneRuntimeScope<TContext>,
): Pick<
  DirectHarnessRuntime<TContext>,
  | 'confirmQueued'
  | 'switchCheckpoint'
  | 'reserveSettingsSwitch'
  | 'setLabel'
  | 'recordUsage'
  | 'submitPrompt'
  | 'submitWorkflowPrompt'
  | 'toolOperationMember'
  | 'submitUserPrompt'
  | 'prompt'
  | 'admitMessage'
  | 'submitInternalMessage'
  | 'registerInputAuthority'
  | 'steer'
  | 'followUp'
  | 'nextRun'
  | 'abort'
  | 'interrupt'
  | 'compact'
  | 'admitCompact'
  | 'compactActiveTool'
  | 'parkAssistantInputs'
  | 'admitResume'
  | 'resume'
  | 'openLane'
  | 'closeLane'
  | 'dispose'
> => ({
  parkAssistantInputs: () => parkAssistantInputs(scope),
  async confirmQueued(id, displayedRevisions) {
    if (scope.options.assistantParticipation) await assertAssistantOn(scope.options);
    if (!(await canDispatchAssistantInput(scope.options, id))) throw new Error('Waiting message unavailable');
    scope.guardUserAdmission();
    scope.assertUnlocked();
    await scope.changeRecord((record) => {
      const item = record.held.find((item) => item.id === id && item.explicitQueue);
      if (!item?.displayedRevisions || scope.handingOff.has(id)) throw new Error('Waiting message unavailable');
      if (settingsMismatch(scope, displayedRevisions)) throw new Error('Settings changed again');
      item.displayedRevisions = { ...displayedRevisions };
    });
    await scope.publish();
    await scope.dispatch();
  },
  reserveSettingsSwitch(id) {
    scope.mainOnly();
    if (scope.disposePromise || scope.state.disposed) throw new Error('Direct harness is disposed');
    if (scope.switchGate?.owner !== undefined) throw new Error('A settings switch is already running');
    if (!scope.switchGate) {
      const released = openSignal();
      scope.switchGate = { released: released.promise, open: released.open };
    }
    const gate = scope.switchGate;
    gate.owner = id;
    // The generation is still live at afterTools. Park only this attempt, independently
    // of the queue gate which survives failure until the person retries.
    const parked = openSignal();
    const resumed = openSignal();
    const boundary: NonNullable<typeof scope.switchBoundary> = {
      park(id) {
        boundary.generation = id;
        parked.open();
        return resumed.promise;
      },
      resume: resumed.open,
    };
    scope.switchBoundary = boundary;
    // Keep the parked generation asleep across batches, but expire the old lease.
    const lease = (): SessionSwitchReservation => {
      let released = false;
      return {
        handoff(next) {
          if (released || scope.disposePromise || scope.state.disposed)
            throw new Error('Settings switch reservation expired');
          released = true;
          gate.owner = next;
          return lease();
        },
        async waitForIdle(signal) {
          if (released) throw new Error('Settings switch reservation expired');
          const ctx = withAbortSignal(signal, scope.context);
          for (;;) {
            signal.throwIfAborted();
            if (!boundary.generation) {
              const idle = new AbortController();
              try {
                await Promise.race([
                  parked.promise,
                  scope.conversation.waitForIdle(withAbortSignal(AbortSignal.any([signal, idle.signal]), ctx)),
                ]);
              } finally {
                idle.abort();
              }
            }
            await awaitWithContext(scope.eventsSettled, ctx);
            const current = await scope.execution();
            signal.throwIfAborted();
            if (released || scope.disposePromise) throw new Error('Settings switch reservation expired');
            const paused = boundary.generation && current?.kind === 'run' && current.status === 'open';
            if ((!current || paused) && !scope.admissionBusy() && !scope.stopAdmissions) {
              await parkInbox(scope);
              signal.throwIfAborted();
              if (released || scope.disposePromise) throw new Error('Settings switch reservation expired');
              return;
            }
            await waitForLaneChange(scope, signal, 100);
          }
        },
        release(applied) {
          if (released) return;
          released = true;
          delete gate.owner;
          delete scope.switchBoundary;
          boundary.resume();
          // Keep the same gate across retries, including prompts waiting on its promise.
          void scope.publish().catch((error) => scope.emit({ type: 'error', code: 'switch', error: String(error) }));
          if (!applied) return;
          scope.switchGate = undefined;
          gate.open();
          void scope.dispatch().catch((error) => scope.emit({ type: 'error', code: 'dispatch', error: String(error) }));
        },
      };
    };
    return lease();
  },
  setLabel: (targetId, label) =>
    scope.writable(() => {
      scope.mainOnly();
      return scope.harness.commit(async (tx) => {
        const labels = (await tx.doc(LabelsDoc)).labels;
        if (label === undefined) delete labels[targetId];
        else labels[targetId] = label;
      }, scope.context);
    }),
  recordUsage: scope.recordUsage,
  submitPrompt: (value, images, mode, metadata, actor, displayedRevisions, mediaRegistration, options, ordinary) =>
    scope.receipts.track(options, (ticket) =>
      scope.admit(
        value,
        images,
        mode,
        metadata,
        actor,
        displayedRevisions,
        mediaRegistration,
        undefined,
        ticket?.id,
        undefined,
        undefined,
        ticket,
        !ticket && !value.trimStart().startsWith('/') ? ordinary : undefined,
      ),
    ),
  submitWorkflowPrompt: (value, actor, requestId, authorize, resolveOperationModelPrompt) => {
    if (resolveOperationModelPrompt && (typeof requestId !== 'string' || !requestId.trim()))
      return Promise.reject(new Error('Operation-specific authority requires a stable request ID.'));
    return scope.admit(
      value,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      actor,
      requestId,
      authorize,
      resolveOperationModelPrompt,
    );
  },
  ...(scope.operationModelPrompt
    ? {
        toolOperationMember: (signal: AbortSignal) =>
          signal.aborted ? undefined : scope.toolMembers.get(toolOperationKey(signal))?.(),
      }
    : {}),
  submitUserPrompt: (message, images, mode, actor, target, revisions, options) =>
    scope.receipts.track(options, (ticket) =>
      scope.submitUserPrompt(message, images, mode, actor, target, revisions, ticket),
    ),
  prompt: async (value, images) => {
    await (
      await scope.admit(value, images)
    ).settled;
  },
  admitMessage: (message) => scope.admit(message),
  registerInputAuthority(owner, check) {
    scope.mainOnly();
    if (!owner || owner.includes(':') || scope.inputAuthorities.has(owner))
      throw new Error('Invalid or duplicate input authority.');
    scope.inputAuthorities.set(owner, check);
    return () => {
      if (scope.inputAuthorities.get(owner) === check) scope.inputAuthorities.delete(owner);
    };
  },
  submitInternalMessage: async function submitInternalMessage(
    message,
    delivery = 'steer',
    requestId = crypto.randomUUID(),
    placementGuard,
    inputOptions,
  ) {
    if (scope.options.assistantParticipation) await assertAssistantOn(scope.options);
    if (typeof message !== 'string' && message.role !== 'user' && message.role !== 'custom')
      throw new Error('Internal input must be user or custom message content');
    const metadata = normalizeEntryMetadata(inputOptions?.metadata);
    if (delivery === 'nextTurn') {
      if (placementGuard !== undefined) throw new Error('Guarded input requires a durable delivery mode.');
      const staged: AgentMessage =
        typeof message === 'string' ? { role: 'user', content: message, timestamp: Date.now() } : message;
      scope.nextTurnMessages.push(staged);
      if (metadata !== undefined) scope.nextTurnMetadata.set(staged, metadata);
      scope.persistNextTurn?.();
      return { settled: Promise.resolve() };
    }
    if (placementGuard !== undefined) scope.mainOnly();
    const preserved: AgentMessage =
      typeof message === 'string' ? { role: 'user', content: message, timestamp: Date.now() } : message;
    // A locked agent records environmental input for its next turn without starting one.
    if (scope.state.agentLocked && placementGuard === undefined) {
      try {
        await scope.appendMessage(preserved, requestId, metadata);
      } catch (error) {
        // A retry of a request first admitted while unlocked is already in the transcript or its inbox.
        if (!(await scope.storage.storage.submissionByRequest(scope.conversation.id, requestId, scope.context)))
          throw asHarnessError(error);
        scope.emit({ type: 'error', code: 'append_recovered', error: 'Append failed; existing submission confirmed' });
      }
      return { settled: Promise.resolve() };
    }
    const deliveryRecord: InternalDeliveryRecord = {
      message: preserved,
      conversationId: scope.conversation.id,
      ...(metadata === undefined ? {} : { metadata }),
    };
    const cohort = scope.settleCohort;
    // Application hooks await durable admission before the switch can release. Stage the
    // input under its stable request ID now, but let the dispatch gate fence promotion.
    const gate = scope.switchGate;
    if (placementGuard === undefined && !cohort && !gate && scope.userAdmission) {
      scope.deferredInternalCount++;
      scope.admittingInternal.add(requestId);
      scope.internalDeliveries.set(requestId, deliveryRecord);
      scope.persistInternal?.();
      const released = scope.userAdmissionSettled;
      // Returning must not wait for the admission, whose settlement can wait for the caller's own event hook.
      const admission: ReturnType<DirectHarnessRuntime['submitInternalMessage']> = released.then(() => {
        scope.deferredInternalCount--;
        scope.admittingInternal.delete(requestId);
        return submitInternalMessage(preserved, delivery, requestId, placementGuard, inputOptions);
      });
      const settled = admission.then((submission) => submission.settled);
      void settled.catch((error) => scope.emit({ type: 'error', code: 'internal_message', error: String(error) }));
      // A later interruption can defer it again.
      const admitted = admission.then((submission) => submission.admitted);
      // Its failure is reported through settled; a caller that needs durability awaits admitted itself.
      void admitted.catch(() =>
        scope.emit({ type: 'error', code: 'internal_admission', error: 'Internal message admission failed' }),
      );
      return { settled, admitted };
    }
    if (scope.external && !gate) throw new Error('An operation is already running');
    // An expired Stop must not hold this trigger: release it so the input wakes the agent.
    if (!scope.attached) await endStopHold(scope, true);
    const entry =
      preserved.role === 'custom'
        ? {
            kind: PO_ENTRY_KIND,
            data: json({ type: 'message', message: preserved, timestamp: preserved.timestamp }),
          }
        : undefined;
    const lane = scope.conversation;
    const guarded = placementGuard !== undefined;
    // Guarded deliveries must never re-enter the journal via passive-context repair.
    scope.admittingInternal.add(requestId);
    let submission: Submission;
    let heldAtAdmission: InputHoldAtAdmission | undefined;
    try {
      const admission = scope.writable(() =>
        lane.commit(async (tx) => {
          const record = scope.attached
            ? scope.laneRecord
            : (JSON.parse((await tx.doc(HeldQueueDoc)).json) as HeldQueue);
          if (scope.options.assistantParticipation) await assertAssistantOn(scope.options);
          if (guarded) {
            heldAtAdmission = scope.switchGate
              ? scope.switchGate.owner === undefined
                ? 'switch_failed'
                : 'switch_pending'
              : stopHoldActive(record)
                ? 'stopped'
                : record.paused
                  ? 'paused'
                  : scope.state.agentLocked
                    ? 'locked'
                    : cohort || scope.userAdmission
                      ? 'queued'
                      : undefined;
          }
          if (
            heldAtAdmission ||
            cohort ||
            scope.switchGate ||
            stopHoldActive(record) ||
            record.resumeOnStart ||
            scope.state.agentLocked
          ) {
            return stageCohortInput(tx, lane.id, cohort?.runId ?? 'hold:' + requestId, requestId, {
              text: text(message),
              message: preserved,
              entry,
              ...(metadata === undefined ? {} : { metadata }),
              delivery,
              scheduling: 'automatic',
              placementGuard,
            });
          }
          return lane.admit(tx, {
            type: 'input',
            content: preserved.content,
            whenBusy: delivery,
            requestId,
            entry,
            ...(metadata === undefined ? {} : { metadata }),
            ...(guarded ? { placementGuard, onAbort: 'keep' as const } : {}),
          });
        }, scope.context),
      );
      cohort?.writes.push(admission);
      const id = await admission;
      const stored = await scope.harness.submission(id, scope.context);
      if (!stored) throw new Error(`Admitted submission ${id} is unavailable`);
      submission = stored;
      if (!guarded) {
        scope.internalDeliveries.set(requestId, deliveryRecord);
        scope.persistInternal?.();
      } else {
        const status = await stored.status(scope.context);
        if (status.status === 'unanswered' && status.entry === undefined)
          throw new Error('Peer input not placed: ' + status.reason);
        heldAtAdmission = status.status === 'queued' ? (heldAtAdmission ?? 'queued') : undefined;
      }
      if (heldAtAdmission || gate || cohort)
        void scope.publish().catch((error) => scope.emit({ type: 'error', code: 'admission', error: String(error) }));
      // Release may have raced the durable write and found no work yet.
      if (!cohort && !scope.switchGate)
        void scope.dispatch().catch((error) => scope.emit({ type: 'error', code: 'dispatch', error: String(error) }));
    } finally {
      scope.admittingInternal.delete(requestId);
    }
    let pendingDelivery = scope.internalDelivery.get(submission.id);
    if (!pendingDelivery) {
      const signal = openSignal();
      pendingDelivery = { done: signal.promise, resolve: signal.open };
      scope.internalDelivery.set(submission.id, pendingDelivery);
    }
    if (scope.deliveredInputs.has(submission.id)) pendingDelivery.resolve();
    const delivered = pendingDelivery.done;
    const settled = (async () => {
      try {
        const status = await submission.wait(scope.context);
        if (status.status === 'unanswered' && status.entry === undefined && (guarded || status.reason === 'revoked'))
          throw new Error(`Peer input not placed: ${status.reason}`);
        if (status.status === 'unanswered' && status.entry === undefined) {
          await scope.conversation.waitForIdle(scope.context);
          await scope.reconcileInternal(requestId, deliveryRecord);
        }
        if (status.status === 'done' || status.entry !== undefined) {
          const live = await scope.harness.snapshot(
            LiveDoc,
            deliveryRecord.conversationId as typeof scope.conversation.id,
            scope.context,
          );
          // Reopened or aged-out receipts have no future run-end notification.
          if (!live?.run?.inputs.some((id) => String(id) === String(submission.id))) pendingDelivery.resolve();
          await delivered;
        }
        await scope.eventsSettled;
        if (!guarded) await scope.reconcileInternal(requestId, deliveryRecord);
      } finally {
        scope.internalDelivery.delete(submission.id);
      }
    })();
    void settled.catch((error) => scope.emit({ type: 'error', code: 'internal_message', error: String(error) }));
    return { settled, ...(heldAtAdmission ? { heldAtAdmission } : {}) };
  },
  steer: async (message, images, targetOperationId, actor, displayedRevisions) => {
    if (scope.options.assistantParticipation) await assertAssistantOn(scope.options);
    if (typeof message !== 'string' && message.role !== 'user')
      throw new Error('Only user messages can steer an agent run');
    await scope.submitUserPrompt(message, images, 'steer', actor, targetOperationId, displayedRevisions);
  },
  followUp: (message, images, actor, displayedRevisions, options) =>
    scope.receipts.track(options, (ticket) =>
      scope.queued(message, images, 'followUp', actor, displayedRevisions, ticket),
    ),
  nextRun: async (message, images) => {
    await scope.queued(message, images, 'nextRun');
  },
  async abort(operationId, extent) {
    const switchBoundary = scope.switchBoundary;
    if (!operationId && !extent) scope.runtime.settingsSwitch?.cancel();
    scope.stopAdmissions++;
    try {
      if (!operationId && extent === 'all') {
        await scope.writable(() => scope.conversation.abortBackground(scope.context));
        return;
      }
      const result = await scope.abort(operationId, false, false, undefined, extent === 'all');
      if (
        operationId &&
        switchBoundary &&
        scope.switchBoundary === switchBoundary &&
        operationId !== scope.switchTask &&
        result !== 'target_ended'
      )
        scope.runtime.settingsSwitch?.cancel();
    } finally {
      scope.stopAdmissions--;
      void scope.dispatch().catch((error) => scope.emit({ type: 'error', code: 'dispatch', error: String(error) }));
    }
  },
  interrupt: scope.interrupt,
  ...compactionControls(scope),
  ...resumeControls(scope),
  openLane(laneConversation, laneOptions) {
    if (scope.attached) return Promise.reject(new Error('Lanes open on the main lane.'));
    return scope.createLaneRuntime<TContext>(
      {
        ...(scope.options.onFullHistoryRead ? { onFullHistoryRead: scope.options.onFullHistoryRead } : {}),
        ...(scope.options.onStatsScan ? { onStatsScan: scope.options.onStatsScan } : {}),
        ...(scope.options.onQueueDiagnostics ? { onQueueDiagnostics: scope.options.onQueueDiagnostics } : {}),
        ...laneOptions,
        assistantParticipation: scope.options.assistantParticipation,
        canDispatchAssistantInput: scope.options.canDispatchAssistantInput,
        onAssistantInputsHeld: scope.options.onAssistantInputsHeld,
        bindProviderSession: scope.options.bindProviderSession,
        platform: scope.platform,
        models: scope.sourceModels,
      },
      {
        harness: scope.harness,
        storage: scope.storage,
        registry: scope.registry,
        snapshots: scope.projection.snapshots,
        metadataIndex: scope.projection.metadataIndex,
        conversation: laneConversation,
        laneProviderSessions: scope.laneProviderSessions,
        ownerClosing: () => scope.state.disposed || scope.disposePromise !== undefined,
        manualCompaction: scope.manualCompaction,
      },
    );
  },
  closeLane(conversationId) {
    if (scope.attached) throw new Error('Lanes close on the main lane.');
    scope.registry.uninstall({ name: laneExtensionName(conversationId) });
  },
  dispose: scope.dispose,
});
