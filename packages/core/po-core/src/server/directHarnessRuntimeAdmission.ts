import { LiveDoc, InboxDoc, type Submission, type Tx } from '@agimon-ai/po-agent';
import type { ImageContent } from '@earendil-works/pi-ai';
import { Deferred, Exit } from 'effect';

import { SETTLEMENT_PREFIX } from '../constants/agentSettled';
import type { PoClientMetadata } from '../schemas/clientMetadata';
import { runPoBoundaryPromise } from '../schemas/effectBoundary';
import type { PoHubMediaRegistration } from '../schemas/hubChannel';
import type { HumanActor } from '../schemas/humanIdentity';
import {
  hasCompaction,
  heldContent,
  type HeldInput,
  type HeldQueue,
  type PromptReceiptRequest,
} from '../services/durableQueue';
import { HeldQueueDoc } from '../services/durableQueue/docs';
import { admittedPrompt } from '../services/durableQueue/promptReceipts';
import type { AgentMessage } from '../types/server/directHarnessRuntime';
import { requireAssistant as assertAssistantOn } from './agentSessionAccess';
import { cancelSubmittedPrompt, settingsMismatch } from './directHarnessRuntimeDispatch';
import {
  OAUTH_REFRESH_ERROR,
  PO_ENTRY_KIND,
  fromContent,
  heldEntry,
  json,
  nativeId,
  safeModelErrorMessage,
  text,
} from './directHarnessRuntimeHelpers';
import type { OperatorTicket } from './directHarnessRuntimeReceipts';
import type { LaneRuntimeScope, OperationPromptResolver } from './directHarnessRuntimeScope';
import { holdSwitchPrompt } from './directHarnessRuntimeSettings';
import { armStopRelease, endStopHold, markStopped } from './directHarnessRuntimeStopHold';

export const createSettleSubmittedPrompt =
  <TContext extends object | undefined>(scope: LaneRuntimeScope<TContext>) =>
  async (
    submission: Submission,
    onAuthExpired: () => void,
    beforeEventsSettled?: (status: Awaited<ReturnType<Submission['wait']>>) => Promise<void>,
  ): Promise<void> => {
    const status = await submission.wait(scope.context);
    let noModelDetail: string | undefined;
    let noModelSnapshotError: unknown;
    if (
      status.status === 'unanswered' &&
      status.reason === 'no_model' &&
      !(typeof status.detail === 'string' && status.detail)
    ) {
      // ponytail: pi-durable omits failNoModel detail from the receipt and keeps it only on latest LiveDoc.runFailure; remove once upstream populates status.detail.
      try {
        const runFailure = (await scope.harness.snapshot(LiveDoc, status.conversationId, scope.context))?.runFailure;
        if (
          runFailure?.reason === 'no_model' &&
          typeof runFailure.detail === 'string' &&
          runFailure.detail &&
          runFailure.inputs.some((id) => String(id) === String(status.id))
        ) {
          noModelDetail = runFailure.detail;
        }
      } catch (error) {
        noModelSnapshotError = error;
      }
    }
    if (beforeEventsSettled) await beforeEventsSettled(status);
    await scope.eventsSettled;
    await scope.reconcile();
    await scope.publish();
    if (status.status === 'unanswered' && status.reason !== 'aborted') {
      // Provider details can contain credentials; only return a fixed safe message.
      if (
        status.reason === 'model_error' &&
        typeof status.detail === 'string' &&
        OAUTH_REFRESH_ERROR.test(status.detail)
      ) {
        onAuthExpired();
      }
      const detail =
        status.reason === 'model_error'
          ? safeModelErrorMessage(status.detail)
          : typeof status.detail === 'string' && status.detail
            ? status.detail
            : noModelDetail;
      const errorMessage = `Agent submission failed: ${status.reason}${typeof detail === 'string' && detail ? `: ${detail}` : ''}`;
      throw noModelSnapshotError !== undefined
        ? new Error(errorMessage, { cause: noModelSnapshotError })
        : new Error(errorMessage);
    }
    if (noModelSnapshotError !== undefined)
      scope.emit({ type: 'error', code: 'model_snapshot', error: 'Model snapshot unavailable' });
    await scope.dispatch();
  };
export const createAdmit =
  <TContext extends object | undefined>(scope: LaneRuntimeScope<TContext>) =>
  async (
    message: string | AgentMessage,
    images?: ImageContent[],
    mode?: 'steer' | 'followUp',
    clientMetadata?: PoClientMetadata,
    actor?: HumanActor,
    displayedRevisions?: Record<string, number>,
    mediaRegistration?: PoHubMediaRegistration,
    workflowActor?: Extract<HumanActor, { kind: 'member' }>,
    requestId: string = crypto.randomUUID(),
    authorize?: () => Promise<void>,
    resolveOperationModelPrompt?: OperationPromptResolver,
    ticket?: OperatorTicket,
    ordinary?: PromptReceiptRequest,
  ) => {
    const target = ordinary?.expectedRunId;
    if (resolveOperationModelPrompt && (!requestId.trim() || !scope.operationModelPrompt))
      throw new Error('Operation-specific authority requires a stable request ID and operationModelPrompt.');
    if (scope.options.assistantParticipation) await assertAssistantOn(scope.options);
    scope.guardUserAdmission();
    if (scope.external && !scope.switchGate) throw new Error('An operation is already running');
    if (target === undefined && !workflowActor && !ticket && typeof message === 'string') {
      if (await scope.dispatchCommand(message, clientMetadata, mediaRegistration))
        return { settled: Promise.resolve(), handledCommand: true };
    }
    if (scope.switchGate || settingsMismatch(scope, displayedRevisions)) {
      if (target !== undefined) throw new Error('target_ended');
      if (!workflowActor && (typeof message === 'string' || message.role === 'user')) {
        return holdSwitchPrompt(scope, message, images, actor, displayedRevisions, undefined, ticket, ordinary);
      }
      // An apply hook (for example Goal kickoff) can await admission, not execution.
      const settled = submit(mode ?? 'followUp').then((next) => next.settled);
      void settled.catch(() => undefined);
      return { settled };
    }
    return submit(mode);

    async function submit(whenBusy: 'steer' | 'followUp' | undefined) {
      while (scope.switchGate) {
        await scope.switchGate.released;
        if (scope.disposePromise) throw new Error('Direct harness is disposed');
      }
      scope.guardUserAdmission();
      if (scope.external) throw new Error('An operation is already running');
      scope.promptAdmissions++;
      let executionKey: string | undefined;
      try {
        if (scope.options.assistantParticipation) await assertAssistantOn(scope.options);
        scope.assertUnlocked();
        await scope.flushNextTurn();
        if (authorize) await authorize();
        const delegatedCustom =
          workflowActor && typeof message !== 'string' && message.role === 'custom' ? message : undefined;
        const content = delegatedCustom ? delegatedCustom.content : heldContent(message, images);
        const timestamp = Date.now();
        const human = workflowActor ? undefined : await scope.humanEntry(message, images, actor, 'person');
        if (
          target === undefined &&
          displayedRevisions &&
          (scope.switchGate || settingsMismatch(scope, displayedRevisions))
        )
          return holdSwitchPrompt(
            scope,
            message,
            images,
            actor,
            displayedRevisions,
            { entry: human },
            ticket,
            ordinary,
          );
        let expectedRunId = target;
        if (
          target !== undefined &&
          (whenBusy !== 'steer' ||
            !target ||
            ((actor?.kind === 'member' || scope.options.assistantParticipation) && (!actor || !human)) ||
            scope.switchGate ||
            settingsMismatch(scope, displayedRevisions))
        )
          throw new Error('target_ended');
        ticket?.check();
        if (ticket && (!human || !actor)) throw new Error('Unverified operator');
        if (
          target === undefined &&
          (scope.options.assistantParticipation || ticket) &&
          !workflowActor &&
          whenBusy &&
          (typeof message === 'string' || message.role === 'user')
        ) {
          const active = await scope.nativeExecution();
          if (ticket?.options.expectedRunId && active?.id !== ticket.options.expectedRunId)
            throw new Error('target_ended');
          if (active) {
            if (whenBusy !== 'steer' || active.kind !== 'run' || !actor || !human) {
              if (ticket?.options.expectedRunId) throw new Error('target_ended');
              return holdSwitchPrompt(
                scope,
                message,
                images,
                actor,
                displayedRevisions,
                { entry: human },
                ticket,
                ordinary,
              );
            }
            ticket?.check();
            ticket?.waiting();
            expectedRunId = active.id;
          } else {
            // Do not implicitly target a run that starts after this check.
            whenBusy = 'followUp';
          }
        }
        const send = (busy: 'steer' | 'followUp' | 'reject', runId: string | undefined) =>
          scope.submitInput(
            {
              type: 'input',
              ...ticket?.input,
              content,
              whenBusy: busy,
              ...(runId === undefined ? {} : { expectedRunId: runId }),
              entry: workflowActor
                ? {
                    kind: PO_ENTRY_KIND,
                    data: json({
                      type: 'message',
                      message: delegatedCustom ?? { role: 'user', content, timestamp },
                      operationActor: workflowActor,
                      ...(resolveOperationModelPrompt ? { operationModelPrompt: true } : {}),
                      timestamp,
                    }),
                  }
                : human,
              requestId,
            },
            resolveOperationModelPrompt,
            undefined,
            displayedRevisions,
            ordinary,
          );
        // Only a run chosen here may be dropped. A caller that named its run must hear that it ended.
        const chosenHere =
          expectedRunId !== undefined && target === undefined && ticket?.options.expectedRunId === undefined;
        if (ordinary?.executionPermitted) {
          executionKey = scope.operationGrantKey(scope.conversation.id, requestId);
          scope.executionGrants.set(executionKey, ordinary.executionPermitted);
        }
        const submission = await send(whenBusy ?? 'reject', expectedRunId).catch((error: unknown) => {
          // The answer finished after it was picked. The commit admitted nothing, so this input starts the next run.
          if (chosenHere && error instanceof Error && error.message === 'target_ended')
            return send('followUp', undefined);
          throw error;
        });
        if (human && !ticket)
          scope.options.onPersonInput?.({ text: text(message), requestId, hostOwner: actor?.kind === 'host' });
        const grantKey = scope.operationGrantKey(scope.conversation.id, requestId);
        await scope.publish();
        if (!workflowActor) await endStopHold(scope);
        const deliveryDeferred = Deferred.makeUnsafe<void>();
        const resolveDelivery = () => {
          Deferred.doneUnsafe(deliveryDeferred, Exit.void);
        };
        const delivered = runPoBoundaryPromise(Deferred.await(deliveryDeferred));
        scope.internalDelivery.set(submission.id, { done: delivered, resolve: resolveDelivery });
        if (scope.deliveredInputs.has(submission.id)) resolveDelivery();
        let authExpiredFailure = false;
        const settled = (async () => {
          try {
            await scope.settleSubmittedPrompt(
              submission,
              () => {
                authExpiredFailure = true;
              },
              async (status) => {
                // A durable receipt can finish before the watcher has queued run_end.
                // Wait for this input's settlement hooks, not the current event tail.
                if (status.status === 'done' || status.entry !== undefined) await delivered;
              },
            );
          } finally {
            scope.internalDelivery.delete(submission.id);
            if (executionKey) scope.executionGrants.delete(executionKey);
            if (resolveOperationModelPrompt && scope.operationGrants.get(grantKey)?.submissionId === submission.id)
              scope.operationGrants.delete(grantKey);
          }
        })();
        void settled.catch((error) =>
          scope.emit(
            authExpiredFailure
              ? { type: 'error', error: String(error), code: 'provider_auth_expired', submissionId: submission.id }
              : { type: 'error', submissionId: submission.id, error: String(error) },
          ),
        );
        return {
          ...(ordinary ? { ordinaryReceipt: admittedPrompt(ordinary.clientRequestId, String(submission.id)) } : {}),
          receipt: ticket?.submitted(String(submission.id)) ?? {
            requestId,
            requestedDelivery: mode ?? 'followUp',
            admissionKind: 'harness_submission' as const,
            submissionId: String(submission.id),
          },
          settled,
          cancel: () => cancelSubmittedPrompt(scope, submission),
        };
      } catch (error) {
        if (executionKey) scope.executionGrants.delete(executionKey);
        throw error;
      } finally {
        scope.promptAdmissions--;
      }
    }
  };
export const createAbort =
  <TContext extends object | undefined>(scope: LaneRuntimeScope<TContext>) =>
  async (operationId?: string, shutdown = false, pauseOnEmpty = false, replacement?: HeldInput, background = false) => {
    if (operationId && operationId === scope.switchTask) {
      // A parked run remains the visible operation while its child is compacting.
      await scope.writable(() => scope.harness.abortTask(nativeId(operationId), scope.context));
      return;
    }
    const current = await scope.execution();
    if (!current || (operationId && current.id !== operationId))
      return operationId ? ('target_ended' as const) : undefined;
    if (current.id === 'legacy-unidentified' && !shutdown)
      throw new Error('Cannot target an unidentified legacy run. Refresh the session.');
    if (current.id === scope.external) {
      scope.externalAbort?.abort();
      return;
    }
    if (current.id.startsWith(SETTLEMENT_PREFIX)) {
      if (scope.attached || pauseOnEmpty) return;
      const conversationId = scope.conversation.id;
      const applied = await scope.writable(() =>
        scope.harness.commit(async (tx) => {
          const doc = await tx.doc(HeldQueueDoc);
          const live = await tx.doc(LiveDoc, conversationId);
          if (live.run || (await hasCompaction(tx, conversationId)) || scope.settling !== current.id || scope.external)
            return false;
          const record = JSON.parse(doc.json) as HeldQueue;
          if (scope.userAdmission && !record.replacementId && !shutdown) return false;
          delete record.replacementId;
          if (!shutdown) {
            markStopped(record);
            delete record.resumeOnStart;
          } else if (!record.paused) record.resumeOnStart = true;
          record.paused = true;
          record.revision++;
          doc.json = JSON.stringify(record);
          return true;
        }, scope.context),
      );
      if (!applied) return 'target_ended' as const;
      await scope.publish();
      if (!shutdown) await armStopRelease(scope);
      return;
    }
    let pausedByAbort = false;
    let emptyPauseRevision: number | undefined;
    const preserve = async (tx: Tx) => {
      const doc = await tx.doc(HeldQueueDoc);
      const record = JSON.parse(doc.json) as HeldQueue;
      if (record.abortOperationId === current.id) {
        if (replacement) throw new Error('target_ended');
        if (!shutdown && !pauseOnEmpty && !record.stopped) {
          delete record.replacementId;
          markStopped(record);
          record.paused = true;
          delete record.resumeOnStart;
          record.revision++;
          doc.json = JSON.stringify(record);
        }
        return;
      }
      const items = (await tx.doc(InboxDoc, scope.conversation.id)).items;
      // Read the current cohort on the mutation line, before any table writes. Do not
      // rely on a pre-Stop snapshot that can miss a concurrent successful admission.
      const requests =
        current.kind === 'run'
          ? await Promise.all(items.map(async (item) => (await tx.submission(item.id))?.requestId))
          : [];
      const moved: HeldInput[] = [];
      for (let index = requests.length - 1; index >= 0; index--) {
        const item = items[index]!;
        const key = requests[index];
        if (item.mode === 'write') continue;
        if (item.expectedRunId !== undefined || item.placementGuard?.startsWith('operator:')) {
          tx.settleSubmission(item.id, { status: 'unanswered', reason: 'target_ended' });
        } else if (item.onAbort === 'keep') {
          // Keep the original receipt. A later resume promotes it without a second submission.
          moved.unshift({
            id: String(item.id),
            placementGuard: item.placementGuard,
            ...fromContent(item.content, item.entry?.data),
            ...heldEntry(item),
            delivery: item.mode,
            scheduling: 'automatic',
            explicitQueue: false,
            cohort: { runId: 'stop:' + item.id, conversationId: scope.conversation.id, submissionId: item.id },
          });
        } else {
          if (key !== undefined && scope.internalDeliveries.has(key)) continue;
          moved.unshift({
            id: crypto.randomUUID(),
            displayedRevisions: record.inboxRevisions?.[item.id],
            ...fromContent(item.content, item.entry?.data),
            ...heldEntry(item),
            delivery: item.mode,
            scheduling: 'automatic',
            explicitQueue: true,
          });
          tx.settleSubmission(item.id, { status: 'unanswered', reason: 'aborted' });
        }
        items.splice(index, 1);
      }
      record.held.unshift(...moved);
      if (!shutdown) delete record.resumeOnStart;
      else if (!record.paused) record.resumeOnStart = true;
      emptyPauseRevision = pauseOnEmpty && !record.paused && record.held.length === 0 ? record.revision + 1 : undefined;
      if (replacement) {
        record.held.unshift(replacement);
        record.replacementId = replacement.id;
      } else delete record.replacementId;
      record.paused = true;
      if (!shutdown && !pauseOnEmpty) markStopped(record);
      pausedByAbort = record.paused;
      record.abortOperationId = current.id;
      record.revision++;
      doc.json = JSON.stringify(record);
    };
    const lane = scope.conversation;
    if (current.kind === 'run') {
      const outcome = await scope.writable(() =>
        lane.abortRun(
          current.id,
          scope.context,
          async (tx, alreadyAborting) => {
            // Only the scheduler can confirm this run still owns the session before interrupting the bridge.
            if (!scope.attached) await preserve(tx);
            if (!alreadyAborting && scope.providerSessionId !== undefined)
              scope.options.providerLifecycle?.abortRun(scope.providerSessionId);
          },
          background,
        ),
      );
      if (outcome === 'target_ended') return outcome;
    } else {
      const outcome = await scope.writable(() =>
        scope.harness.abortTask(nativeId(current.id), scope.context, scope.attached ? undefined : preserve),
      );
      if (outcome === 'terminal') return 'target_ended' as const;
    }
    if (!scope.attached) await scope.publish();
    await scope.reconcile();
    if (!shutdown && !pauseOnEmpty) await armStopRelease(scope);
    if (!pausedByAbort && (await scope.clearSettledAbort(current.id))) {
      await scope.publish();
      void scope.dispatch().catch((error) => scope.emit({ type: 'error', code: 'dispatch', error: String(error) }));
    }
    return emptyPauseRevision;
  };
export const createInterrupt =
  <TContext extends object | undefined>(scope: LaneRuntimeScope<TContext>) =>
  async () => {
    scope.runtime.settingsSwitch?.cancel();
    await scope.abort(undefined, true);
    await scope.writable(() => scope.conversation.abort(scope.context));
    await scope.eventsSettled;
  };
export const createAdmissionBusy =
  <TContext extends object | undefined>(scope: LaneRuntimeScope<TContext>) =>
  () =>
    scope.userAdmission ||
    scope.promptAdmissions > 0 ||
    !!scope.settling ||
    scope.promotingCohort ||
    scope.handingOff.size > 0 ||
    scope.admittingInternal.size > 0 ||
    scope.compactionAdmission;
export { assertAssistantOn };
export { createRecover } from './directHarnessRuntimeRecovery';
export { canDispatchAssistantInput } from './directHarnessRuntimeParticipation';
