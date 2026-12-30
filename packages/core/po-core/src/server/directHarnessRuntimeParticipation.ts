import type { SubmissionId, Tx } from '@agimon-ai/po-agent';
import { humanInputProjection } from '@agimon-ai/po-agent/sessionFormat';
import { poForbidden, PoProtocolError } from '@agimon-ai/po-contract';

import { admitDeliveryTx, heldContent, type HeldInput, type HeldQueue } from '../services/durableQueue';
import { HeldQueueDoc } from '../services/durableQueue/docs';
import type { DirectHarnessRuntime } from '../types/server/directHarnessRuntime';
import type { LaneRuntimeScope } from './directHarnessRuntimeScope';

export async function canDispatchAssistantInput<TContext extends object | undefined>(
  options: LaneRuntimeScope<TContext>['options'],
  id: string,
) {
  if (options.assistantParticipation && (await options.assistantParticipation()) !== 'on') return false;
  return options.canDispatchAssistantInput?.(id) ?? true;
}

export async function nextAssistantInput<TContext extends object | undefined>(
  options: LaneRuntimeScope<TContext>['options'],
  inputs: HeldInput[],
  eligible: (item: HeldInput) => boolean,
) {
  for (const item of inputs) {
    if (eligible(item) && (await canDispatchAssistantInput(options, item.id))) return item;
  }
  return undefined;
}

// Cohort placement is synchronous after this snapshot and can also admit an older held input.
export async function blockedAssistantInputs<TContext extends object | undefined>(
  scope: LaneRuntimeScope<TContext>,
  tx: Tx,
) {
  const blocked = new Set<string>();
  if (scope.options.assistantParticipation || scope.options.canDispatchAssistantInput) {
    const record = JSON.parse((await tx.doc(HeldQueueDoc)).json) as HeldQueue;
    for (const item of record.held) {
      if (!(await canDispatchAssistantInput(scope.options, item.id))) blocked.add(item.id);
    }
  }
  return blocked;
}

export const createCanPromoteCohort =
  <TContext extends object | undefined>(scope: LaneRuntimeScope<TContext>) =>
  () =>
    !scope.state.disposed &&
    !scope.disposePromise &&
    scope.stopAdmissions === 0 &&
    !scope.state.agentLocked &&
    !scope.userAdmission &&
    !scope.promptAdmissions &&
    !scope.external &&
    !scope.switchGate &&
    !scope.compactionAdmission &&
    scope.handingOff.size === 0;

export const createSubmitArbitrated =
  <TContext extends object | undefined>(
    scope: LaneRuntimeScope<TContext>,
  ): NonNullable<DirectHarnessRuntime<TContext>['submitArbitrated']> =>
  async (request, actorKey, actor, validate) => {
    scope.assertUnlocked();
    const entry = await scope.humanEntry(request.message, undefined, actor);
    if (!entry) throw poForbidden('Verified sender required.');
    const receiptId = crypto.randomUUID();
    const operationId = request.targetOperationId;
    const lane = scope.conversation;
    let targeted: SubmissionId | undefined;
    scope.guardUserAdmission();
    const { response, admittedNew } = await scope.admitUser(() =>
      scope.writable(() =>
        lane.commit(async (tx) => {
          await validate();
          scope.assertUnlocked();
          if (scope.switchGate) throw poForbidden('Settings change pending.');
          const result = await admitDeliveryTx(tx, {
            ...request,
            actorKey,
            entry,
            receiptId,
            now: Date.now(),
            intent: operationId === undefined ? 'next_run' : 'steer',
            steer: async () => {
              if (!operationId) throw poForbidden('Steer target required.');
              const record = JSON.parse((await tx.doc(HeldQueueDoc)).json) as HeldQueue;
              if (record.abortOperationId === operationId)
                throw new PoProtocolError({ code: 'conflict', message: 'target_ended' });
              try {
                targeted = await lane.admit(tx, {
                  type: 'input',
                  requestId: receiptId,
                  whenBusy: 'steer',
                  expectedRunId: operationId,
                  content: humanInputProjection(entry.data)?.model ?? heldContent(request.message),
                  entry,
                });
              } catch (error) {
                if (error instanceof Error && error.message === 'target_ended')
                  throw new PoProtocolError({ code: 'conflict', message: 'target_ended' });
                throw error;
              }
            },
          });
          await validate();
          scope.assertUnlocked();
          if (scope.switchGate) throw poForbidden('Settings change pending.');
          return result;
        }, scope.context),
      ),
    );
    if (admittedNew) {
      if (targeted) {
        const submission = await scope.harness.submission(targeted, scope.context);
        if (submission)
          void submission
            .wait(scope.context)
            .then((status) => {
              if (status.status === 'unanswered' && status.reason === 'target_ended')
                scope.emit({ type: 'error', code: 'user_prompt', submissionId: status.id, error: status.reason });
            })
            .catch((error) => scope.emit({ type: 'error', code: 'user_prompt', error: String(error) }));
      }
      await scope.publish();
    }
    return response;
  };
