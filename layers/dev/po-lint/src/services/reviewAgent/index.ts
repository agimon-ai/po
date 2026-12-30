import type { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { PO_DELEGATION_FINISHED_EVENT } from '@agimon-ai/po-session/delegation';
import { Deferred, Effect } from 'effect';

import { ReviewFailure } from '../../dataTypes/reviewErrors';
import { runReview } from '../reviewLimiter';
import type { ReviewAgentBinding, ReviewAgentRequest } from './type';

/** Run label only: the reviewer is an inline agent, so no plugin or domain has to define it. */
const REVIEW_RUN = 'lint';

const REVIEWER_PROMPT = [
  'You review files against vibe-lint rules. Each file line is listed as `LINE#HASH|code`.',
  'Report only real violations of the listed rules. Copy the `LINE#HASH` tag of the offending line exactly; use null when no single line is at fault. Never invent a tag, a rule identifier, or a file path.',
  'Reply with the JSON object the request describes and nothing else. When nothing violates a rule, reply `{"violations": []}`.',
].join('\n\n');

/** Run one silent review through the session's delegation service and return the agent's final reply. */
export async function runReviewAgent(
  binding: ReviewAgentBinding,
  request: ReviewAgentRequest,
  invocation?: typeof PoInvocation.Service,
): Promise<string> {
  if (request.signal?.aborted) {
    throw request.signal.reason instanceof Error ? request.signal.reason : new Error('Review cancelled.');
  }
  const requestId = `po-lint/${crypto.randomUUID()}`;
  const program = Effect.gen(function* () {
    if (binding.withdrawn && (yield* Deferred.isDone(binding.withdrawn)))
      return yield* new ReviewFailure({ message: 'Review agent withdrawn.' });
    const reply = yield* Deferred.make<string, ReviewFailure>();
    yield* Effect.acquireRelease(
      Effect.sync(() =>
        binding.scope.on(PO_DELEGATION_FINISHED_EVENT, (event) => {
          if (event.requestId !== requestId) return;
          Deferred.doneUnsafe(
            reply,
            event.status === 'completed' && event.output
              ? request.strictModel && (!request.model || event.model !== request.model)
                ? Effect.fail(
                    new ReviewFailure({ message: 'Review agent answered with a different or missing model.' }),
                  )
                : Effect.succeed(event.output)
              : Effect.fail(
                  new ReviewFailure({ message: event.error ?? 'The review agent run ended ' + event.status + '.' }),
                ),
          );
        }),
      ),
      (unsubscribe) => Effect.sync(unsubscribe),
    );
    // Request acceptance and terminal delivery are separate. Keep listening while cancellation is in progress.
    const failed = (cause: unknown) =>
      Deferred.doneUnsafe(
        reply,
        Effect.fail(new ReviewFailure({ cause, message: cause instanceof Error ? cause.message : String(cause) })),
      );
    const terminal = Deferred.await(reply);
    const done = binding.withdrawn
      ? Effect.raceFirst(
          terminal,
          Deferred.await(binding.withdrawn).pipe(
            Effect.andThen(Effect.fail(new ReviewFailure({ message: 'Review agent withdrawn.' }))),
          ),
        )
      : terminal;
    yield* Effect.addFinalizer(() =>
      Effect.gen(function* () {
        if (yield* Deferred.isDone(reply)) return;
        const cancelled = binding.service.cancel({ requestId, reason: 'Lint review cancelled.' });
        if (cancelled?.status === 'accepted') yield* Effect.ignore(done);
      }),
    );
    try {
      void binding.service
        .request({
          requestId,
          taskId: requestId,
          agent: REVIEW_RUN,
          inlineAgent: { systemPrompt: REVIEWER_PROMPT, tools: ['read', 'grep', 'find', 'ls'] },
          prompt: request.prompt,
          cwd: request.cwd,
          timeoutMs: request.timeoutMs,
          internal: true,
          purpose: 'background-review',
          ...(request.strictModel ? { strictModel: true } : {}),
          // Its own empty history: the prompt carries the rules and files, and a person's `defaultContext: fork`
          // override must not copy the parent conversation into every review.
          context: 'fresh',
          ...(request.model ? { model: request.model } : {}),
        })
        .catch(failed);
    } catch (error) {
      failed(error);
    }
    return yield* done;
  });
  return runReview(Effect.scoped(program), invocation, request.signal);
}
