import { InboxDoc } from '@agimon-ai/po-agent';
import type { ImageContent } from '@earendil-works/pi-ai';
import { Effect } from 'effect';

import { runPoBoundaryPromise } from '../schemas/effectBoundary';
import type { HumanActor } from '../schemas/humanIdentity';
import { type PromptReceiptRequest, heldRequestId, type HeldQueue, type HeldInput } from '../services/durableQueue';
import { HeldQueueDoc } from '../services/durableQueue/docs';
import { admittedPrompt } from '../services/durableQueue/promptReceipts';
import type { AgentMessage } from '../types/server/directHarnessRuntime';
import { cancelSubmittedPrompt, settingsMismatch } from './directHarnessRuntimeDispatch';
import { fromContent, heldEntry } from './directHarnessRuntimeHelpers';
import type { OperatorTicket } from './directHarnessRuntimeReceipts';
import type { LaneRuntimeScope } from './directHarnessRuntimeScope';

// A parked generation resumes under the new settings. Pull unplaced interactive
// inputs out of its inbox before applying, preserving each original receipt.
export async function parkInbox<TContext extends object | undefined>(
  scope: LaneRuntimeScope<TContext>,
  recovering = false,
) {
  if (scope.attached || !(await scope.readRecord()).inboxRevisions) return;
  await scope.writable(() =>
    scope.harness.commit(async (tx) => {
      const doc = await tx.doc(HeldQueueDoc);
      const record = JSON.parse(doc.json) as HeldQueue;
      if (!record.inboxRevisions) return;
      const conversationId = scope.conversation.id;
      const { items } = await tx.doc(InboxDoc, conversationId);
      const moved: HeldInput[] = [];
      let changed = false;
      for (let index = items.length - 1; index >= 0; index--) {
        const item = items[index]!;
        const displayedRevisions = record.inboxRevisions[item.id];
        if (
          item.mode === 'write' ||
          !displayedRevisions ||
          (recovering && !scope.switchGate && !settingsMismatch(scope, displayedRevisions))
        )
          continue;
        changed = true;
        items.splice(index, 1);
        delete record.inboxRevisions[item.id];
        if (item.expectedRunId !== undefined || item.placementGuard?.startsWith('operator:')) {
          tx.settleSubmission(item.id, { status: 'unanswered', reason: 'target_ended' });
          continue;
        }
        moved.unshift({
          id: String(item.id),
          displayedRevisions,
          ...fromContent(item.content, item.entry?.data),
          ...heldEntry(item),
          delivery: item.mode,
          scheduling: 'automatic',
          explicitQueue: true,
          cohort: { conversationId, runId: 'settings:' + item.id, submissionId: item.id },
        });
      }
      if (!changed) return;
      record.held.unshift(...moved);
      record.revision++;
      doc.json = JSON.stringify(record);
    }, scope.context),
  );
}

// Acknowledge only after the prompt is visible in the durable queue. The dispatcher
// owns handoff, including recovery; this waiter never submits a second copy.
export async function holdSwitchPrompt<TContext extends object | undefined>(
  scope: LaneRuntimeScope<TContext>,
  message: string | AgentMessage,
  images: ImageContent[] | undefined,
  actor?: HumanActor,
  displayedRevisions?: Record<string, number>,
  prepared?: { entry: Awaited<ReturnType<typeof scope.humanEntry>> },
  ticket?: OperatorTicket,
  ordinary?: PromptReceiptRequest,
) {
  scope.assertUnlocked();
  const entry = prepared ? prepared.entry : await scope.humanEntry(message, images, actor, 'person');
  if (ticket && !entry) throw new Error('Unverified operator');
  if (ticket?.options.expectedRunId) throw new Error('target_ended');
  const conversation = scope.conversation.id;
  const id = ticket?.id ?? crypto.randomUUID();
  const key = scope.operationGrantKey(conversation, heldRequestId(id));
  if (ordinary?.executionPermitted) scope.executionGrants.set(key, ordinary.executionPermitted);
  try {
    await scope.enqueue(message, images, 'followUp', true, entry, displayedRevisions, ticket, ordinary, id);
  } catch (error) {
    scope.executionGrants.delete(key);
    throw error;
  }
  const settled = settleHeldPrompt(scope, id).finally(() => {
    scope.executionGrants.delete(key);
  });
  void settled.catch((error) => scope.emit({ type: 'error', code: 'user_prompt', error: String(error) }));
  return {
    ...(ordinary ? { ordinaryReceipt: admittedPrompt(ordinary.clientRequestId, id) } : {}),
    receipt: ticket?.held('transfer_held') ?? {
      requestId: heldRequestId(id),
      requestedDelivery: 'followUp' as const,
      admissionKind: 'held_queue' as const,
      heldEntryId: id,
      reason: 'transfer_held',
    },
    settled,
    cancel: async () => {
      // Switch holds are main-lane only. Unlike public Remove, the caller owns the prompt
      // through handoff. Dispatch rechecks membership in the same commit as admission.
      const result = await scope.writable(() =>
        scope.harness.commit(async (tx) => {
          const doc = await tx.doc(HeldQueueDoc);
          const record = JSON.parse(doc.json) as HeldQueue;
          const index = record.held.findIndex((item) => item.id === id);
          if (index < 0) return (await tx.submissionByRequest(conversation, heldRequestId(id)))?.id;
          record.held.splice(index, 1);
          record.revision++;
          doc.json = JSON.stringify(record);
          return 'removed' as const;
        }, scope.context),
      );
      if (result === 'removed') {
        scope.receipts.get(id)?.settle('removed');
        await scope.publish();
      } else if (result !== undefined) {
        const submission = await scope.harness.submission(result, scope.context);
        if (!submission) throw new Error('Queued prompt receipt is unavailable.');
        await cancelSubmittedPrompt(scope, submission);
      }
    },
  };
}

async function settleHeldPrompt<TContext extends object | undefined>(scope: LaneRuntimeScope<TContext>, id: string) {
  const conversation = scope.conversation.id;
  for (;;) {
    const epoch = scope.laneEpoch;
    if (scope.disposePromise || scope.state.disposed) throw new Error('Direct harness is disposed');
    const record = await scope.readRecord();
    if (!record.held.some((item) => item.id === id)) break;
    if (scope.disposePromise || epoch !== scope.laneEpoch) continue;
    await runPoBoundaryPromise(
      Effect.callback<void>((resume) => {
        const wake = () => {
          scope.laneWaiters.delete(wake);
          resume(Effect.void);
        };
        scope.laneWaiters.add(wake);
        return Effect.sync(() => {
          scope.laneWaiters.delete(wake);
        });
      }),
    );
  }
  const receipt = await scope.storage.storage.submissionByRequest(conversation, heldRequestId(id), scope.context);
  if (!receipt) throw new Error('Queued prompt was removed before delivery.');
  const submission = await scope.harness.submission(receipt.id, scope.context);
  if (!submission) throw new Error('Queued prompt receipt is unavailable.');
  await scope.settleSubmittedPrompt(submission, () => {
    scope.emit({
      type: 'error',
      code: 'provider_auth_expired',
      submissionId: receipt.id,
      error: 'Authentication expired',
    });
  });
}
