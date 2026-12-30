import { LiveDoc, type Submission, type SubmissionDraft, type SubmissionId } from '@agimon-ai/po-agent';
import { convertToLlm, humanInputProjection } from '@agimon-ai/po-agent/sessionFormat';

import {
  type PromptReceiptRequest,
  trackInboxSettings,
  admitCohort,
  heldContent,
  heldRequestId,
  type HeldQueue,
} from '../services/durableQueue';
import { HeldQueueDoc } from '../services/durableQueue/docs';
import { recordPromptReceipt } from '../services/durableQueue/promptReceipts';
import { requireAssistant as assertAssistantOn } from './agentSessionAccess';
import { PO_ENTRY_KIND, asHarnessError, json, type InternalDeliveryRecord } from './directHarnessRuntimeHelpers';
import {
  canDispatchAssistantInput,
  blockedAssistantInputs,
  nextAssistantInput,
} from './directHarnessRuntimeParticipation';
import type { LaneRuntimeScope, OperationPromptResolver } from './directHarnessRuntimeScope';

// A missing vector denotes a legacy or non-interactive input. An empty vector
// is a real first display and must not match a later settings revision.
export function settingsMismatch<TContext extends object | undefined>(
  scope: LaneRuntimeScope<TContext>,
  displayed?: Record<string, number>,
) {
  if (displayed === undefined) return false;
  const current = scope.runtime.settingsSwitch?.revisions?.();
  return (
    !current ||
    Object.keys(current).length !== Object.keys(displayed).length ||
    Object.entries(current).some(([axis, revision]) => displayed[axis] !== revision)
  );
}

export const createReconcileInternal =
  <TContext extends object | undefined>(scope: LaneRuntimeScope<TContext>) =>
  (requestId: string, item: InternalDeliveryRecord): Promise<void> => {
    const existing = scope.reconcilingInternal.get(requestId);
    if (existing) return existing;
    const work = (async () => {
      if (scope.admittingInternal.has(requestId)) return;
      const target =
        item.conversationId === scope.conversation.id
          ? scope.conversation
          : await scope.harness.conversation(item.conversationId as typeof scope.conversation.id, scope.context);
      if (!target) throw new Error('Internal delivery conversation is unavailable');
      let receipt = await scope.storage.storage.submissionByRequest(target.id, requestId, scope.context);
      // A failed native run can strand queued inputs. Never withdraw from a surviving run.
      if (receipt?.status === 'queued' && !(await scope.harness.snapshot(LiveDoc, target.id, scope.context))?.run) {
        const id = receipt.id;
        if ((await scope.readRecord()).held.some((q) => q.cohort?.submissionId === id)) return;
        await scope.harness.abortSubmission(id, scope.context);
        receipt = await scope.storage.storage.submissionByRequest(target.id, requestId, scope.context);
      }
      if (receipt?.status === 'queued') return;
      if (receipt?.reason === 'revoked') {
        scope.internalDeliveries.delete(requestId);
        scope.persistInternal?.();
        return;
      }
      if (!receipt || (receipt.status === 'unanswered' && receipt.entry === undefined)) {
        if ((await scope.harness.snapshot(LiveDoc, target.id, scope.context))?.run) return;
        const draft: SubmissionDraft = {
          type: 'write',
          requestId: `${requestId}:context`,
          entry: {
            kind: PO_ENTRY_KIND,
            data: json({ type: 'message', message: item.message, timestamp: item.message.timestamp }),
            model: convertToLlm([item.message]),
            ...(item.metadata === undefined ? {} : { metadata: item.metadata }),
          },
        };
        let fallback;
        try {
          fallback = await scope.writable(() => target.submit(draft, scope.context));
        } catch (error) {
          const accepted = await scope.storage.storage.submissionByRequest(
            target.id,
            `${requestId}:context`,
            scope.context,
          );
          fallback = accepted && (await scope.harness.submission(accepted.id, scope.context));
          if (!fallback) throw asHarnessError(error);
        }
        if ((await fallback.wait(scope.context)).status !== 'done') throw new Error('Internal context write failed');
      }
      scope.internalDeliveries.delete(requestId);
      scope.persistInternal?.();
    })().finally(() => {
      scope.reconcilingInternal.delete(requestId);
    });
    scope.reconcilingInternal.set(requestId, work);
    return work;
  };
export const createReconcile =
  <TContext extends object | undefined>(scope: LaneRuntimeScope<TContext>) =>
  async () => {
    // Withdraw all stranded internal inputs before any passive write can flush an idle native inbox.
    for (const [requestId, item] of scope.internalDeliveries) {
      if (scope.admittingInternal.has(requestId)) continue;
      if (
        (await scope.harness.snapshot(LiveDoc, item.conversationId as typeof scope.conversation.id, scope.context))?.run
      )
        continue;
      const receipt = await scope.storage.storage.submissionByRequest(
        item.conversationId as typeof scope.conversation.id,
        requestId,
        scope.context,
      );
      if (
        receipt?.status === 'queued' &&
        !(await scope.readRecord()).held.some((q) => q.cohort?.submissionId === receipt.id)
      )
        await scope.harness.abortSubmission(receipt.id, scope.context);
    }
    for (const [requestId, item] of scope.internalDeliveries) await scope.reconcileInternal(requestId, item);
  };
export const createSubmitInput =
  <TContext extends object | undefined>(scope: LaneRuntimeScope<TContext>) =>
  async (
    draft: SubmissionDraft & { requestId: string },
    resolve?: OperationPromptResolver,
    replacement?: { id: string; emptyPauseRevision: number | undefined },
    displayedRevisions?: Record<string, number>,
    ordinary?: PromptReceiptRequest,
  ) => {
    if (draft.type === 'input') {
      const content = humanInputProjection(draft.entry?.data)?.model;
      if (content !== undefined) draft = { ...draft, content };
    }
    if (resolve) {
      const lane = scope.conversation;
      const key = scope.operationGrantKey(lane.id, draft.requestId);
      let grant: { submissionId: SubmissionId; resolve: OperationPromptResolver } | undefined;
      try {
        const id = await scope.writable(() =>
          lane.commit(async (tx) => {
            // Check and admit on the same durable mutation line. Never regrant a duplicate or replay.
            if (await tx.submissionByRequest(lane.id, draft.requestId))
              throw new Error('Operation-specific authority requires a new request ID.');
            if (scope.options.assistantParticipation) await assertAssistantOn(scope.options);
            const submissionId = await lane.admit(tx, draft);
            grant = { submissionId, resolve };
            scope.operationGrants.set(key, grant);
            return submissionId;
          }, scope.context),
        );
        const submission = await scope.harness.submission(id, scope.context);
        if (!submission) throw new Error('Operation-specific submission unavailable.');
        return submission;
      } catch (error) {
        if (grant && scope.operationGrants.get(key) === grant) scope.operationGrants.delete(key);
        throw asHarnessError(error);
      }
    }
    try {
      if ((ordinary || displayedRevisions || scope.options.assistantParticipation) && !replacement) {
        const lane = scope.conversation;
        const id = await scope.writable(() =>
          lane.commit(async (tx) => {
            if (scope.options.assistantParticipation) await assertAssistantOn(scope.options);
            const submissionId = await lane.admit(tx, draft);
            if (ordinary) await recordPromptReceipt(tx, ordinary, String(submissionId));
            if (!displayedRevisions) return submissionId;
            const doc = await tx.doc(HeldQueueDoc);
            const record = JSON.parse(doc.json) as HeldQueue;
            await trackInboxSettings(tx, lane.id, record, submissionId, displayedRevisions);
            doc.json = JSON.stringify(record);
            return submissionId;
          }, scope.context),
        );
        const submission = await scope.harness.submission(id, scope.context);
        if (!submission) throw new Error('Interactive receipt unavailable');
        return submission;
      }
      if (replacement) {
        const lane = scope.conversation;
        const id = await scope.writable(() =>
          lane.commit(async (tx) => {
            const doc = await tx.doc(HeldQueueDoc);
            const record = JSON.parse(doc.json) as HeldQueue;
            const index = record.held.findIndex((item) => item.id === replacement.id);
            if (index < 0) throw new Error('Replacement removed');
            if (scope.disposePromise || scope.state.disposed) throw new Error('Session is closed');
            if (record.replacementId !== replacement.id || scope.switchGate) throw new Error('Replacement held');
            scope.assertUnlocked();
            if (!(await canDispatchAssistantInput(scope.options, replacement.id))) throw new Error('Replacement held');
            if (scope.options.assistantParticipation) await assertAssistantOn(scope.options);
            const submissionId = await lane.admit(tx, draft);
            record.held.splice(index, 1);
            delete record.replacementId;
            if (record.revision === replacement.emptyPauseRevision) {
              record.paused = false;
              delete record.abortOperationId;
            }
            record.revision++;
            doc.json = JSON.stringify(record);
            return submissionId;
          }, scope.context),
        );
        const submission = await scope.harness.submission(id, scope.context);
        if (!submission) throw new Error('Replacement receipt unavailable');
        return submission;
      }
      return await scope.writable(() => scope.conversation.submit(draft, scope.context));
    } catch (error) {
      const accepted = await scope.storage.storage.submissionByRequest(
        scope.conversation.id,
        draft.requestId,
        scope.context,
      );
      const submission = accepted && (await scope.harness.submission(accepted.id, scope.context));
      if (!submission) throw asHarnessError(error);
      return submission;
    }
  };
export { createCanPromoteCohort } from './directHarnessRuntimeParticipation';
export const createPromoteCohort = <TContext extends object | undefined>(scope: LaneRuntimeScope<TContext>) =>
  scope.trackReleaseAdmission(async () => {
    if (scope.promotingCohort || !scope.canPromoteCohort()) return false;
    scope.promotingCohort = true;
    const fenced = new Error('Settle batch promotion was fenced');
    try {
      const promoted = await scope.writable(() =>
        scope.harness.commit(async (tx) => {
          const blocked = await blockedAssistantInputs(scope, tx);
          const result = await admitCohort(
            tx,
            scope.conversation.id,
            scope.settings,
            scope.canPromoteCohort,
            (item) => !blocked.has(item.id) && !settingsMismatch(scope, item.displayedRevisions),
          );
          if (
            result &&
            (!scope.canPromoteCohort() ||
              (scope.options.assistantParticipation && (await scope.options.assistantParticipation()) !== 'on'))
          )
            throw fenced;
          return result;
        }, scope.context),
      );
      // A raw commit does not enable scheduling the way Conversation.submit() does.
      if (promoted) scope.harness.resume();
      return promoted;
    } catch (error) {
      if (error === fenced) return false;
      throw asHarnessError(error);
    } finally {
      scope.promotingCohort = false;
    }
  });
// Unpaused, held inputs move to pi.inbox: paused leftovers at once, explicitly queued ones one run at a time.
export const createDispatch =
  <TContext extends object | undefined>(scope: LaneRuntimeScope<TContext>) =>
  (): Promise<void> => {
    if (scope.dispatching) {
      scope.dispatchRequested = true;
      return scope.dispatching;
    }
    return (scope.dispatching = (async () => {
      while (!scope.state.disposed && !scope.disposePromise) {
        const record = await scope.readRecord();
        if (
          scope.state.agentLocked ||
          scope.userAdmission ||
          scope.external ||
          scope.switchGate ||
          scope.compactionAdmission ||
          record.paused ||
          record.abortOperationId
        )
          break;
        if (scope.options.assistantParticipation && (await scope.options.assistantParticipation()) !== 'on') break;
        const idle = !(await scope.execution());
        // A pending batch is a queue boundary, even while it cannot run.
        // Keeping one message waiting for confirmation must not stall unrelated work.
        const item = await nextAssistantInput(
          scope.options,
          record.held,
          (q) =>
            !settingsMismatch(scope, q.displayedRevisions) &&
            (q.cohort ? q.cohort.conversationId === scope.conversation.id : idle || !q.explicitQueue),
        );
        if (!item || scope.userAdmission || scope.external) break;
        if (item.placementGuard?.startsWith('operator:') && !scope.receipts.authorized(item.id)) {
          await scope.removeQueued(item.id);
          continue;
        }
        if (item.cohort) {
          if (!idle || scope.settling || !(await scope.promoteCohort())) break;
          await scope.publish();
          continue;
        }
        try {
          // Claim on the mutation line so a concurrent removal sees the handoff.
          const claimed = await scope.changeRecord((r) => {
            if (
              scope.state.agentLocked ||
              scope.userAdmission ||
              scope.external ||
              scope.switchGate ||
              scope.compactionAdmission ||
              r.paused ||
              r.abortOperationId
            )
              return false;
            const pending = r.held.find((q) => q.id === item.id);
            if (!pending || settingsMismatch(scope, pending.displayedRevisions)) return false;
            scope.handingOff.add(item.id);
            return true;
          });
          if (!claimed) continue;
          const draft = {
            type: 'input' as const,
            content:
              humanInputProjection(item.entry?.data)?.model ?? heldContent(item.message ?? item.text, item.images),
            whenBusy: 'followUp' as const,
            requestId: heldRequestId(item.id),
            ...(item.placementGuard?.startsWith('operator:')
              ? { placementGuard: item.placementGuard, ...scope.receipts.get(item.id)?.input }
              : {}),
            ...(item.entry ? { entry: item.entry } : {}),
            ...(item.metadata ? { metadata: item.metadata } : {}),
          };
          if (scope.attached) {
            if (!(await canDispatchAssistantInput(scope.options, item.id))) break;
            await scope.submitInput(draft);
            await scope.changeRecord((r) => {
              r.held = r.held.filter((q) => q.id !== item.id);
            });
          } else {
            // A claim fences removal, not Stop. Recheck the durable fence on the admission line,
            // retiring the held copy in the same commit so Stop cannot preserve it twice.
            const lane = scope.conversation;
            await scope.writable(() =>
              lane.commit(async (tx) => {
                const doc = await tx.doc(HeldQueueDoc);
                const current = JSON.parse(doc.json) as HeldQueue;
                if (
                  current.paused ||
                  current.abortOperationId ||
                  scope.switchGate ||
                  scope.userAdmission ||
                  scope.state.agentLocked ||
                  scope.external ||
                  scope.compactionAdmission
                )
                  return;
                const index = current.held.findIndex((q) => q.id === item.id);
                if (index < 0 || settingsMismatch(scope, current.held[index]!.displayedRevisions)) return;
                if (!(await canDispatchAssistantInput(scope.options, item.id))) return;
                const submissionId = await lane.admit(tx, draft);
                const revisions = current.held[index]!.displayedRevisions;
                if (revisions) await trackInboxSettings(tx, lane.id, current, submissionId, revisions);
                current.held.splice(index, 1);
                current.revision++;
                doc.json = JSON.stringify(current);
              }, scope.context),
            );
          }
        } finally {
          scope.handingOff.delete(item.id);
        }
        await scope.publish();
      }
    })().finally(() => {
      scope.dispatching = undefined;
      if (scope.dispatchRequested) {
        scope.dispatchRequested = false;
        void scope.dispatch().catch((error) => scope.emit({ type: 'error', code: 'dispatch', error: String(error) }));
      }
    }));
  };
export async function cancelSubmittedPrompt<TContext extends object | undefined>(
  scope: LaneRuntimeScope<TContext>,
  submission: Submission,
) {
  const result = await scope.writable(() => submission.abort(scope.context));
  if (result !== 'already_placed') return;
  // Only placement proves ownership. A later turn can already be live while projection is pending.
  const live = await scope.harness.snapshot(LiveDoc, scope.conversation.id, scope.context);
  if (live?.run?.runId && live.run.inputs.includes(submission.id)) await scope.runtime.abort(live.run.runId);
}
