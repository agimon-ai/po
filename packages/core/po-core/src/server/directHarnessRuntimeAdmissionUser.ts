import { PoProtocolError } from '@agimon-ai/po-contract';
import type { ImageContent } from '@earendil-works/pi-ai';
import { Deferred, Exit } from 'effect';

import { SETTLEMENT_PREFIX } from '../constants/agentSettled';
import { runPoBoundaryPromise } from '../schemas/effectBoundary';
import type { HumanActor } from '../schemas/humanIdentity';
import { heldContent, heldRequestId, type HeldInput } from '../services/durableQueue';
import type { AgentMessage } from '../types/server/directHarnessRuntime';
import { requireAssistant as assertAssistantOn } from './agentSessionAccess';
import { settingsMismatch } from './directHarnessRuntimeDispatch';
import { fromContent, text } from './directHarnessRuntimeHelpers';
import type { OperatorTicket } from './directHarnessRuntimeReceipts';
import type { LaneRuntimeScope } from './directHarnessRuntimeScope';
import { holdSwitchPrompt } from './directHarnessRuntimeSettings';
import { endStopHold } from './directHarnessRuntimeStopHold';

export const createAdmitUser =
  <TContext extends object | undefined>(scope: LaneRuntimeScope<TContext>) =>
  async <T>(work: () => Promise<T>): Promise<T> => {
    scope.userAdmission = true;
    const settledDeferred = Deferred.makeUnsafe<void>();
    scope.userAdmissionSettled = runPoBoundaryPromise(Deferred.await(settledDeferred));
    scope.releaseUserAdmission = () => {
      Deferred.doneUnsafe(settledDeferred, Exit.void);
    };
    try {
      return await work();
    } finally {
      scope.userAdmission = false;
      scope.releaseUserAdmission?.();
      scope.releaseUserAdmission = undefined;
      // A settlement dispatch that ran while admission was held stopped at the userAdmission gate; ask again.
      void scope.dispatch().catch((error) => scope.emit({ type: 'error', code: 'dispatch', error: String(error) }));
    }
  };
export const createSubmitUserPrompt =
  <TContext extends object | undefined>(scope: LaneRuntimeScope<TContext>) =>
  async (
    message: string | Extract<AgentMessage, { role: 'user' }>,
    images?: ImageContent[],
    mode?: 'reject' | 'steer',
    actor?: HumanActor,
    expectedRunId?: string,
    displayedRevisions?: Record<string, number>,
    ticket?: OperatorTicket,
  ) => {
    // Only the legacy two-argument host call has ambient interrupt authority.
    const submissionMode = mode ?? 'reject';
    if (mode === 'reject' && !actor) throw new Error('Unverified operator');
    if (scope.options.assistantParticipation) await assertAssistantOn(scope.options);
    scope.guardUserAdmission();
    if (scope.external && !scope.switchGate) throw new Error('An operation is already running');
    if (typeof message === 'string' ? !message && !images?.length : !message.content.length)
      throw new Error('User input must contain text or an image');
    if (submissionMode === 'steer' && !expectedRunId && scope.options.assistantParticipation) {
      const active = await scope.nativeExecution();
      if (active?.kind !== 'run' || !actor) {
        const reason = 'steer_requires_target_operation';
        throw new PoProtocolError({ code: 'conflict', message: reason, reason });
      }
      expectedRunId = active.id;
    }
    if (expectedRunId !== undefined && (scope.switchGate || (await scope.nativeExecution())?.id !== expectedRunId))
      throw new Error('target_ended');
    if (!ticket && expectedRunId === undefined && typeof message === 'string' && (await scope.dispatchCommand(message)))
      return { settled: Promise.resolve(), handledCommand: true };
    if (scope.switchGate || settingsMismatch(scope, displayedRevisions)) {
      if (expectedRunId !== undefined) throw new Error('target_ended');
      // A delayed interruption must not abort work started by the newly applied settings.
      return holdSwitchPrompt(scope, message, images, actor, displayedRevisions, undefined, ticket);
    }
    scope.assertUnlocked();
    scope.guardUserAdmission();
    if (scope.external) throw new Error('An operation is already running');
    return scope.admitUser(async () => {
      const entry = await scope.humanEntry(message, images, actor, 'person');
      const content = heldContent(message, images);
      const current = submissionMode === 'reject' ? await scope.execution() : null;
      if (ticket && (!actor || !entry)) throw new Error('Unverified operator');
      if (submissionMode === 'reject' && expectedRunId !== undefined && current?.id !== expectedRunId)
        throw new Error('target_ended');
      if (expectedRunId !== undefined && (!actor || !entry)) throw new Error('Unverified operator');
      // Authorized voice input may replace a run, not a navigation or compaction task.
      if (current && ticket && current.kind !== 'run') throw new Error('target_ended');
      if (current && !ticket && actor && !(await scope.runtime.ownsOperation?.(actor, current.id)))
        throw new Error('Operation not owned by operator');
      const replacement: HeldInput | undefined =
        current?.kind === 'run' && !current.id.startsWith(SETTLEMENT_PREFIX) && !scope.attached
          ? {
              id: ticket?.id ?? crypto.randomUUID(),
              ...(ticket ? { placementGuard: ticket.input.placementGuard } : {}),
              ...fromContent(content, entry?.data),
              ...(entry ? { entry } : {}),
              delivery: 'followUp',
              scheduling: 'held',
              explicitQueue: true,
            }
          : undefined;
      let emptyPauseRevision: number | undefined;
      if (scope.options.assistantParticipation) await assertAssistantOn(scope.options);
      if (submissionMode === 'reject') {
        ticket?.check();
        const outcome = current ? await scope.abort(current.id, false, true, replacement) : undefined;
        if (outcome === 'target_ended') throw new Error('target_ended');
        emptyPauseRevision = outcome;
        await scope.conversation.waitForIdle(scope.context);
        await scope.eventsSettled;
      }
      await scope.flushNextTurn();
      if (displayedRevisions && (scope.switchGate || settingsMismatch(scope, displayedRevisions))) {
        if (submissionMode === 'steer' && expectedRunId !== undefined) throw new Error('target_ended');
        if (replacement && ticket) throw new Error('Replacement held');
        return holdSwitchPrompt(scope, message, images, actor, displayedRevisions, { entry }, ticket);
      }
      ticket?.check();
      const requestId = replacement ? heldRequestId(replacement.id) : (ticket?.id ?? crypto.randomUUID());
      const submission = await scope.submitInput(
        {
          type: 'input',
          ...ticket?.input,
          content,
          whenBusy: submissionMode,
          entry,
          ...(submissionMode === 'steer' && expectedRunId !== undefined ? { expectedRunId } : {}),
          requestId,
        },
        undefined,
        replacement && { id: replacement.id, emptyPauseRevision },
        displayedRevisions,
      );
      if (entry && !ticket)
        scope.options.onPersonInput?.({ text: text(message), requestId, hostOwner: actor?.kind === 'host' });
      if (!replacement && emptyPauseRevision !== undefined)
        await scope.changeRecord((record) => {
          if (record.revision !== emptyPauseRevision) return;
          record.paused = false;
          delete record.abortOperationId;
        });
      await endStopHold(scope);
      let authExpiredFailure = false;
      const settled = scope.settleSubmittedPrompt(submission, () => {
        authExpiredFailure = true;
      });
      void settled.catch((error) =>
        scope.emit(
          authExpiredFailure
            ? { type: 'error', code: 'provider_auth_expired', submissionId: submission.id, error: String(error) }
            : { type: 'error', code: 'user_prompt', submissionId: submission.id, error: String(error) },
        ),
      );
      await scope.publish();
      return {
        receipt: ticket?.submitted(String(submission.id)) ?? {
          requestId,
          requestedDelivery: submissionMode === 'steer' ? ('steer' as const) : ('interrupt' as const),
          admissionKind: 'harness_submission' as const,
          submissionId: String(submission.id),
        },
        settled,
      };
    });
  };
