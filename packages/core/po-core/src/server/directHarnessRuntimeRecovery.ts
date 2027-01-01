import { InboxDoc, LiveDoc, type SubmissionId } from '@agimon-ai/po-agent';

import { heldRequestId, type HeldInput, type HeldQueue } from '../services/durableQueue';
import { HeldQueueDoc } from '../services/durableQueue/docs';
import { requireAssistant as assertAssistantOn } from './agentSessionAccess';
import { fromContent, heldEntry, isMachineMessage, nativeId } from './directHarnessRuntimeHelpers';
import type { LaneRuntimeScope } from './directHarnessRuntimeScope';
import { parkInbox } from './directHarnessRuntimeSettings';
import { armStopRelease } from './directHarnessRuntimeStopHold';
import { generationContext } from './generationGate';

// Keep native submission receipts alive, but move inputs out of reach of automatic turn boundaries.
// The caller persists all IDs, including internal cohorts that must not appear in the operator queue.
export async function parkAssistantInputs<TContext extends object | undefined>(scope: LaneRuntimeScope<TContext>) {
  scope.mainOnly();
  const conversationId = scope.conversation.id;
  return scope.writable(() =>
    scope.harness.commit(async (tx) => {
      const doc = await tx.doc(HeldQueueDoc);
      const record = JSON.parse(doc.json) as HeldQueue;
      const { items } = await tx.doc(InboxDoc, conversationId);
      const moved: HeldInput[] = [];
      const expired: { id: SubmissionId; reason: 'revoked' | 'target_ended' }[] = [];
      for (let i = items.length - 1; i >= 0; i--) {
        const item = items[i]!;
        if (item.mode === 'write') continue;
        if (item.expectedRunId !== undefined || item.placementGuard?.startsWith('operator:')) {
          expired.push({ id: item.id, reason: item.expectedRunId !== undefined ? 'target_ended' : 'revoked' });
          delete record.inboxRevisions?.[item.id];
          items.splice(i, 1);
          continue;
        }
        const request = (await tx.submission(item.id))?.requestId;
        const id = request?.startsWith(heldRequestId('')) ? request.slice(heldRequestId('').length) : String(item.id);
        moved.unshift({
          id,
          ...fromContent(item.content, item.entry?.data),
          ...heldEntry(item),
          placementGuard: item.placementGuard,
          displayedRevisions: record.inboxRevisions?.[item.id],
          delivery: item.mode,
          scheduling: 'automatic',
          explicitQueue:
            item.placementGuard === undefined &&
            !isMachineMessage(item.entry?.data) &&
            !(request && scope.internalDeliveries.has(request)),
          cohort: { conversationId, runId: 'participation:' + item.id, submissionId: item.id },
        });
        delete record.inboxRevisions?.[item.id];
        items.splice(i, 1);
      }
      // Finish all submission reads before settling on the same mutation line.
      for (const { id, reason } of expired) tx.settleSubmission(id, { status: 'unanswered', reason });
      if (moved.length || expired.length) {
        record.held.unshift(...moved);
        record.revision++;
        doc.json = JSON.stringify(record);
      }
      return record.held.map((item) => item.id);
    }, scope.context),
  );
}

const durableRecovery =
  <TContext extends object | undefined>(scope: LaneRuntimeScope<TContext>) =>
  async () => {
    if (
      !scope.attached &&
      scope.options.assistantParticipation &&
      (await scope.options.assistantParticipation()) !== 'on'
    ) {
      const ids = await parkAssistantInputs(scope);
      if (ids.length) await scope.options.onAssistantInputsHeld?.(ids);
    }
    // A scoped turn's operation fence is activation-local. Do not resume it without that fence.
    if (!scope.attached && scope.options.resume) {
      const live = await scope.harness.snapshot(LiveDoc, scope.conversation.id, scope.context);
      if (live?.run)
        for (const id of live.run.inputs) {
          const submission = await scope.harness.submission(id, scope.context);
          if (!submission) throw new Error('Missing live submission during recovery.');
          if ((await submission.status(scope.context)).requestId?.startsWith('scoped-wake:')) {
            if (!live.run.runId) throw new Error('Cannot resume a scoped wake without its fence.');
            await scope.conversation.abortRun(live.run.runId, scope.context);
            break;
          }
        }
    }
    await parkInbox(scope, true);
    const r = await scope.readRecord();
    // Older stores may contain only the host intent. Never replay it against a successor.
    const current = r.abortOperationId ? await scope.nativeExecution() : null;
    if (current?.id === r.abortOperationId) {
      if (current?.kind === 'run') await scope.conversation.abortRun(current.id, scope.context);
      else if (current) await scope.harness.abortTask(nativeId(current.id), scope.context);
    }
    // A crash between handing a held input to pi.inbox and dropping it from held leaves it in both.
    const accepted = new Set<string>();
    for (const item of r.held)
      if (
        !item.cohort &&
        (await scope.storage.storage.submissionByRequest(scope.conversation.id, heldRequestId(item.id), scope.context))
      )
        accepted.add(item.id);
    await scope.reconcile();
    const stillAborting = r.abortOperationId ? (await scope.nativeExecution())?.id === r.abortOperationId : false;
    await scope.changeRecord((record) => {
      record.held = record.held.filter((q) => !accepted.has(q.id));
      if (!scope.userAdmission) delete record.replacementId;
      if (record.resumeOnStart && !record.stopped) {
        record.paused = false;
        delete record.resumeOnStart;
        delete record.abortOperationId;
      } else if (
        !record.paused &&
        r.abortOperationId &&
        record.abortOperationId === r.abortOperationId &&
        !stillAborting
      ) {
        delete record.abortOperationId;
      }
    });
  };

export function createRecover<TContext extends object | undefined>(scope: LaneRuntimeScope<TContext>) {
  const reconcile = durableRecovery(scope);
  let admission: Promise<void> | undefined;
  let activation: Promise<void> | undefined;
  const activate = async (durable: Promise<void>) => {
    await durable;
    if (!scope.attached) await armStopRelease(scope);
  };
  return async (stage?: 'admission' | 'resume') => {
    if (stage === 'admission') return (admission ??= Promise.resolve().then(reconcile));
    if (!admission) return activate(reconcile());
    // Host recovery and resume admission share both the durable pass and Stop timer.
    await (activation ??= activate(admission));
    if (stage === 'resume') {
      admission = undefined;
      activation = undefined;
    }
  };
}

function resumeDrive<TContext extends object | undefined>(scope: LaneRuntimeScope<TContext>) {
  const caller = generationContext.current();
  if (caller?.kind !== 'request') return scope.harness.resume();
  if (!caller.scope.active) throw new Error('The resuming request is no longer active.');
  caller.scope.signal.throwIfAborted();
  // Boot waits only for admission. Recovered tasks must acquire their own plugin leases.
  generationContext.run(undefined, () => scope.harness.resume());
}

export const resumeControls = <TContext extends object | undefined>(scope: LaneRuntimeScope<TContext>) => ({
  async admitResume() {
    await scope.recover('resume');
    const resumed = !!(await scope.execution());
    if (scope.options.assistantParticipation) await assertAssistantOn(scope.options);
    resumeDrive(scope);
    const settled = (async () => {
      await scope.conversation.waitForIdle(scope.context);
      await scope.eventsSettled;
      await scope.dispatch();
    })();
    void settled.catch((error) => scope.emit({ type: 'error', code: 'resume', error: String(error) }));
    return { resumed, settled };
  },
  async resume() {
    await scope.recover();
    const resumed = !!(await scope.execution());
    if (scope.options.assistantParticipation) await assertAssistantOn(scope.options);
    resumeDrive(scope);
    if (resumed) {
      await scope.conversation.waitForIdle(scope.context);
      await scope.eventsSettled;
    }
    void scope.dispatch().catch((error) => scope.emit({ type: 'error', error: String(error) }));
    return resumed;
  },
});
