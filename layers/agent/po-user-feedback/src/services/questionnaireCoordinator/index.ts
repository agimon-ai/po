import { Cause, Effect, Exit, Semaphore } from 'effect';

import { FeedbackOperationFailed } from '../../dataTypes/feedbackErrors';
import type { QuestionnaireResult } from '../../types/questionnaire';
import { runFeedbackEffect, standaloneFeedback } from '../feedbackSession';

export interface QuestionnaireRunContext {
  signal: AbortSignal;
  reportProgress: (result: QuestionnaireResult) => void;
}

export type QuestionnaireRunner = (context: QuestionnaireRunContext) => Promise<QuestionnaireResult>;

export class QuestionnaireCoordinator {
  constructor(readonly invocation = standaloneFeedback) {}
  private readonly gate = Semaphore.makeUnsafe(1);
  private readonly closed = new AbortController();
  private readonly running = new Set<Promise<QuestionnaireResult>>();

  async enqueue(runner: QuestionnaireRunner, externalSignal?: AbortSignal): Promise<QuestionnaireResult> {
    const signal = externalSignal ? AbortSignal.any([this.closed.signal, externalSignal]) : this.closed.signal;
    let answers: QuestionnaireResult['answers'] = [];
    if (signal.aborted) return { answers, cancelled: true };
    const present = Effect.tryPromise({
      try: (request: AbortSignal) => {
        const operation = runner({
          signal: request,
          reportProgress: (result) => {
            if (!request.aborted) answers = result.answers.map((answer) => ({ ...answer }));
          },
        });
        // The client may continue cleaning up after interruption releases the permit.
        this.running.add(operation);
        return operation.finally(() => this.running.delete(operation));
      },
      catch: (cause) => new FeedbackOperationFailed({ cause }),
    });
    const exit = await this.invocation.runExit(this.gate.withPermits(1)(present), { signal });
    if (Exit.isSuccess(exit)) return exit.value;
    if (Cause.hasInterrupts(exit.cause)) {
      // Let an already queued presenter take the released permit before settling cancellation.
      await this.invocation.runExit(Effect.yieldNow);
      return { answers, cancelled: true };
    }
    const error = Cause.squash(exit.cause);
    throw error instanceof FeedbackOperationFailed ? error.cause : error;
  }
  shutdown(): void {
    this.closed.abort();
  }
  async waitForIdle(): Promise<void> {
    if (!this.closed.signal.aborted) await runFeedbackEffect(this.gate.withPermit(Effect.void), this.invocation);
    await Promise.allSettled(this.running);
  }
}
