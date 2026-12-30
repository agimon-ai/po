import type { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { Cause, Effect, Exit, Result } from 'effect';

import { FeedbackReplyFailed } from '../../../dataTypes/feedbackErrors';
export async function feedbackReply(
  work: () => Promise<void>,
  invocation: typeof PoInvocation.Service,
  signal?: AbortSignal,
): Promise<{ ok: true } | { ok: false; message: string }> {
  if (signal?.aborted) return { ok: false, message: 'Feedback could not be updated.' };
  const exit = await invocation.runExit(
    Effect.tryPromise({ try: work, catch: (cause) => new FeedbackReplyFailed({ cause }) }).pipe(
      Effect.withSpan('po_user_feedback.reply', {}, { captureStackTrace: false }),
    ),
    { signal },
  );
  if (Exit.isSuccess(exit)) return { ok: true };
  if (!Cause.hasDies(exit.cause)) {
    const failure = Cause.findError(exit.cause);
    if (Result.isSuccess(failure)) {
      const error = failure.success.cause;
      return { ok: false, message: error instanceof Error ? error.message : String(error) };
    }
  }
  return { ok: false, message: 'Feedback could not be updated.' };
}
