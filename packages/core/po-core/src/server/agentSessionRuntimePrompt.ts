import { PoProtocolError } from '@agimon-ai/po-contract';
import { type Context } from '@agimon-ai/po-contract/context';
import { OperationCancelledError } from '@agimon-ai/po-logsink/telemetry/core';
import { Deferred, Exit } from 'effect';

import { SETTLEMENT_PREFIX } from '../constants/agentSettled';
import type { PoBoundaryFailure } from '../dataTypes/effectBoundaryErrors';
import { type PromptArgs } from '../exports/sessionProtocol';
import type { PoClientMetadata } from '../schemas/clientMetadata';
import { poBoundaryFailure, runPoBoundaryPromise } from '../schemas/effectBoundary';
import type { PoHubMediaRegistration } from '../schemas/hubChannel';
import type { HumanActor } from '../schemas/humanIdentity';
import type { PromptReceiptRequest } from '../services/durableQueue';
import { observe } from '../services/serverTelemetry';
import { requireAssistant } from './agentSessionAccess';
import { type AgentSessionRuntimeState, type AgentSessionPublisher } from './agentSessionRuntimeLive';
import {
  interactiveSender,
  isSelectionCommand,
  type PromptLatency,
  type AgentSessionRuntime,
} from './agentSessionRuntimeSupport';

// Observe late failures without changing the rejection delivered to the caller.
function observePrompt(operation: Promise<unknown>): void {
  observe(
    operation.catch((error: unknown) => {
      if (!(error instanceof OperationCancelledError)) throw error;
    }),
  );
}

export function createAgentSessionPromptMethods(
  ctx: AgentSessionRuntimeState,
  publisher: AgentSessionPublisher,
): Pick<AgentSessionRuntime, 'prompt'> {
  const { options, settlers, promptFailures } = ctx;
  const { requireLive, guardContext, awaitSettled, messageArgs, reportPromptLatency } = publisher;
  return {
    async prompt(
      text: string | PromptArgs,
      context: Context,
      clientMetadata?: PoClientMetadata,
      actor?: HumanActor,
      mediaRegistration?: PoHubMediaRegistration,
      receipt?: PromptReceiptRequest,
    ) {
      if (options.runtime.assistantParticipation) await requireAssistant(options.runtime);
      requireLive();
      if (context.abortSignal?.aborted) throw new OperationCancelledError({ cause: context.abortSignal.reason });
      const args = messageArgs(text);
      const waitFor = typeof text === 'string' ? 'settled' : (text.waitFor ?? 'settled');
      if (waitFor !== 'accepted' && waitFor !== 'settled') throw new Error('Invalid prompt acknowledgement mode');
      let projection: ReturnType<typeof awaitSettled> | undefined;
      let latency: PromptLatency | undefined;
      let callerCancelled = false;
      let cancelSubmission: (() => Promise<void>) | undefined;
      let failed: Error | undefined;
      let admitted = false;
      const failureDeferred = Deferred.makeUnsafe<void, PoBoundaryFailure>();
      const rejectFailure = (error: Error): void => {
        Deferred.doneUnsafe(failureDeferred, Exit.fail(poBoundaryFailure(error)));
      };
      const failure = runPoBoundaryPromise(Deferred.await(failureDeferred));
      const fail = (error: Error): void => {
        if (failed !== undefined) return;
        failed = error;
        projection?.reject(error);
        rejectFailure(error);
        if (latency !== undefined) {
          reportPromptLatency(error instanceof OperationCancelledError ? 'cancelled' : 'failed', latency);
          if (ctx.promptLatency === latency) ctx.promptLatency = undefined;
        }
      };
      // The caller need not wait for admission. Only a receipt can authorize cancellation.
      const cancelAdmitted = (): void => {
        if (cancelSubmission && waitFor === 'settled') {
          observe(
            cancelSubmission().catch(() => {
              if (!options.telemetry) throw new Error('Could not abort the cancelled prompt.');
              return options.telemetry.recordEvent('po_server.prompt_abort_failed', { session_id: options.sessionId });
            }),
          );
        }
      };
      const cancel = (): void => {
        if (failed !== undefined) return;
        callerCancelled = true;
        fail(new OperationCancelledError({ cause: context.abortSignal?.reason }));
        // D4: once durably admitted, a dropped socket only stops waiting; explicit abort cancels the run.
        if (!admitted) cancelAdmitted();
      };
      const guardPrompt = (): void => {
        if (failed !== undefined) throw failed;
        guardContext(context);
      };
      const submit = async () => {
        guardPrompt();
        // Native admission checks again because a new run may have started since the lifecycle read.
        const revisions = typeof text === 'string' ? undefined : text.displayedRevisions;
        const sender: [
          HumanActor?,
          Record<string, number>?,
          PoHubMediaRegistration?,
          undefined?,
          PromptReceiptRequest?,
        ] = receipt
          ? [actor, revisions, mediaRegistration, undefined, receipt]
          : mediaRegistration
            ? [actor, revisions, mediaRegistration]
            : interactiveSender(actor, revisions);
        const submission = await options.runtime
          .submitPrompt(args.message, args.images, 'steer', clientMetadata, ...sender)
          .catch((error: unknown) => {
            // The targeted run can close between the lifecycle check and durable admission.
            if (receipt?.expectedRunId && error instanceof Error && error.message === 'target_ended')
              throw new PoProtocolError({ code: 'conflict', message: 'target_ended' });
            throw error;
          });
        observePrompt(submission.settled);
        cancelSubmission = submission.cancel;
        if (callerCancelled) cancelAdmitted();
        else admitted = true;
        guardPrompt();
        return submission;
      };
      const span = <T>(name: string, callback: () => Promise<T>): Promise<T> => {
        const operation = options.telemetry
          ? options.telemetry.runInSpan(name, { session_id: options.sessionId }, callback)
          : callback();
        observePrompt(operation);
        return operation;
      };
      const run = async (): Promise<void> => {
        guardPrompt();
        const lifecycle = await options.runtime.readLifecycle();
        guardPrompt();
        const target = receipt?.expectedRunId;
        if (
          target !== undefined &&
          (target.startsWith(SETTLEMENT_PREFIX) ||
            lifecycle.operation?.kind !== 'run' ||
            lifecycle.operation.id !== target ||
            lifecycle.operation.status !== 'open')
        )
          throw new PoProtocolError({ code: 'conflict', message: 'target_ended' });
        if (lifecycle.operation !== null || settlers.size > 0) {
          if (isSelectionCommand(args.message)) {
            const handled = await options.runtime.dispatchCommand(args.message, clientMetadata, mediaRegistration);
            guardPrompt();
            if (handled) return;
          }
        }
        if (waitFor === 'accepted' && !options.telemetry) {
          await submit();
          return;
        }
        const startedAt = Date.now();
        latency = { startedAt, lastStageAt: startedAt, reported: new Set() };
        // An overlapping prompt cannot prove which frames answer it, so only an idle start owns response phases.
        ctx.promptLatency ??= latency;
        const settled = (projection = awaitSettled());
        observePrompt(settled.promise);
        const admittedDeferred = waitFor === 'accepted' ? Deferred.makeUnsafe<void>() : undefined;
        const resolveAdmission = admittedDeferred
          ? () => {
              Deferred.doneUnsafe(admittedDeferred, Exit.void);
            }
          : undefined;
        const admitted = admittedDeferred ? runPoBoundaryPromise(Deferred.await(admittedDeferred)) : undefined;
        const completion = span('po_server.prompt_to_settled', async () => {
          const submission = await span('po_server.prompt_admission', submit);
          guardPrompt();
          if (submission.handledCommand) {
            settled.resolve();
            if (ctx.promptLatency === latency) ctx.promptLatency = undefined;
          }
          reportPromptLatency('accepted', latency);
          resolveAdmission?.();
          await Promise.all([
            span('po_server.prompt_engine_settlement', () => submission.settled),
            span('po_server.prompt_projection_settlement', () => settled.promise),
          ]);
        }).catch((error: unknown) => {
          const cause = error instanceof Error ? error : new Error(String(error));
          fail(cause);
          throw cause;
        });
        if (admitted) await Promise.race([admitted, completion]);
        else await completion;
      };
      promptFailures.add(fail);
      context.abortSignal?.addEventListener('abort', cancel, { once: true });
      try {
        await Promise.race([run(), failure]);
      } catch (error) {
        const cause = error instanceof Error ? error : new Error(String(error));
        fail(cause);
        throw cause;
      } finally {
        promptFailures.delete(fail);
        context.abortSignal?.removeEventListener('abort', cancel);
      }
    },
  };
}
