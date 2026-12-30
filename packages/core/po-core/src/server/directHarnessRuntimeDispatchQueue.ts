import { LiveDoc } from '@agimon-ai/po-agent';
import { humanInputProjection } from '@agimon-ai/po-agent/sessionFormat';
import type { ImageContent } from '@earendil-works/pi-ai';

import type { PoVoiceAdmissionReceipt } from '../schemas/headlessSession';
import type { HumanActor } from '../schemas/humanIdentity';
import {
  type PromptReceiptRequest,
  trackInboxSettings,
  heldContent,
  heldRequestId,
  type HeldInput,
  type HeldQueue,
} from '../services/durableQueue';
import { HeldQueueDoc } from '../services/durableQueue/docs';
import { recordPromptReceipt } from '../services/durableQueue/promptReceipts';
import type { AgentMessage } from '../types/server/directHarnessRuntime';
import { requireAssistant as assertAssistantOn } from './agentSessionAccess';
import { settingsMismatch } from './directHarnessRuntimeDispatch';
import { PO_ENTRY_KIND, json, text } from './directHarnessRuntimeHelpers';
import { canDispatchAssistantInput } from './directHarnessRuntimeParticipation';
import type { OperatorTicket } from './directHarnessRuntimeReceipts';
import type { LaneRuntimeScope } from './directHarnessRuntimeScope';

export const createHumanEntry =
  <TContext extends object | undefined>(scope: LaneRuntimeScope<TContext>) =>
  async (message: string | AgentMessage, images: ImageContent[] | undefined, actor?: HumanActor, origin?: 'person') => {
    if (!actor) return undefined;
    const identity = await scope.options.resolveHumanIdentity?.(actor);
    if (!identity) return undefined;
    const timestamp = Date.now();
    return {
      kind: PO_ENTRY_KIND,
      data: json({
        type: 'message',
        message: {
          role: 'custom',
          customType: 'po-input',
          display: true,
          content: heldContent(message, images),
          timestamp,
          details: { sender: { kind: 'human', id: identity.profileId, name: identity.name } },
        },
        humanAuthor: { version: 1, profileId: identity.profileId, sessionId: scope.sessionId },
        ...(origin ? { inputOrigin: origin } : {}),
        ...(scope.options.operationModelPrompt && actor.kind === 'member' ? { operationActor: actor } : {}),
        timestamp,
      }),
    };
  };
export const createEnqueue =
  <TContext extends object | undefined>(scope: LaneRuntimeScope<TContext>) =>
  async (
    message: string | AgentMessage,
    images: ImageContent[] | undefined,
    delivery: HeldInput['delivery'],
    explicitQueue: boolean,
    entry?: Awaited<ReturnType<typeof scope.humanEntry>>,
    displayedRevisions?: Record<string, number>,
    ticket?: OperatorTicket,
    ordinary?: PromptReceiptRequest,
    heldId?: ReturnType<typeof crypto.randomUUID>,
  ) => {
    if (scope.options.assistantParticipation) await assertAssistantOn(scope.options);
    ticket?.check();
    const id = ticket?.id ?? heldId ?? crypto.randomUUID();
    const heldReason =
      ticket &&
      (scope.switchGate || settingsMismatch(scope, displayedRevisions)
        ? 'transfer_held'
        : (await canDispatchAssistantInput(scope.options, id))
          ? 'explicit_queue'
          : 'approval_blocked');
    await scope.changeRecord((r, tx) => {
      ticket?.check();
      r.held.push({
        id,
        ...(ticket ? { placementGuard: ticket.input.placementGuard } : {}),
        text: text(message),
        ...(images ? { images } : {}),
        ...(typeof message === 'string' ? {} : { message }),
        delivery,
        scheduling: 'automatic',
        explicitQueue,
        ...(displayedRevisions ? { displayedRevisions } : {}),
        ...(entry ? { entry } : {}),
      });
      if (ordinary) {
        if (!tx) throw new Error('Prompt receipts require durable admission');
        return recordPromptReceipt(tx, ordinary, id);
      }
      return undefined;
    });
    if (heldReason) ticket?.held(heldReason);
    if (scope.options.assistantParticipation && (await scope.options.assistantParticipation()) !== 'on')
      await scope.options.onAssistantInputsHeld?.([id]);
    await scope.publish();
    void scope.dispatch().catch((error) => scope.emit({ type: 'error', code: 'dispatch', error: String(error) }));
    return { id };
  };
export const createQueued =
  <TContext extends object | undefined>(scope: LaneRuntimeScope<TContext>) =>
  async (
    message: string | AgentMessage,
    images: ImageContent[] | undefined,
    delivery: 'followUp' | 'nextRun',
    actor?: HumanActor,
    displayedRevisions?: Record<string, number>,
    ticket?: OperatorTicket,
  ): Promise<PoVoiceAdmissionReceipt> => {
    if (scope.options.assistantParticipation) await assertAssistantOn(scope.options);
    scope.guardUserAdmission();
    scope.assertUnlocked();
    const entry = await scope.humanEntry(message, images, actor, 'person');
    if (ticket && !entry) throw new Error('Unverified operator');
    const requestId = ticket?.id ?? crypto.randomUUID();
    scope.promptAdmissions++;
    try {
      const lane = scope.conversation;
      const admitted = await scope.writable(() =>
        lane.commit(async (tx) => {
          const current = scope.attached
            ? scope.laneRecord
            : (JSON.parse((await tx.doc(HeldQueueDoc)).json) as HeldQueue);
          if (
            scope.switchGate ||
            scope.external ||
            current.paused ||
            current.abortOperationId ||
            settingsMismatch(scope, displayedRevisions)
          )
            return false;
          scope.assertUnlocked();
          if (scope.options.assistantParticipation) {
            if ((await tx.doc(LiveDoc, lane.id)).run) return false;
            await assertAssistantOn(scope.options);
          }
          ticket?.check();
          const submissionId = await lane.admit(tx, {
            ...ticket?.input,
            type: 'input',
            content: humanInputProjection(entry?.data)?.model ?? heldContent(message, images),
            whenBusy: 'followUp',
            requestId,
            ...(entry ? { entry } : {}),
          });
          if (displayedRevisions) {
            await trackInboxSettings(tx, lane.id, current, submissionId, displayedRevisions);
            (await tx.doc(HeldQueueDoc)).json = JSON.stringify(current);
          }
          return submissionId;
        }, scope.context),
      );
      if (!admitted) {
        const { id } = await scope.enqueue(
          message,
          images,
          delivery,
          !!ticket || !!scope.options.assistantParticipation || !!scope.switchGate || !!displayedRevisions,
          entry,
          displayedRevisions,
          ticket,
        );
        return (
          ticket?.held('explicit_queue') ?? {
            requestId: heldRequestId(id),
            requestedDelivery: 'followUp',
            admissionKind: 'held_queue',
            heldEntryId: id,
            reason: 'explicit_queue',
          }
        );
      }
      await scope.publish();
      return (
        ticket?.submitted(String(admitted)) ?? {
          requestId,
          requestedDelivery: 'followUp',
          admissionKind: 'harness_submission',
          submissionId: String(admitted),
        }
      );
    } finally {
      scope.promptAdmissions--;
    }
  };
