import { defineRoute, PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { Cause, Effect, Exit, Result } from 'effect';

import { PromptRequestFailed } from '../../../../dataTypes/promptErrors';
import { scopedPromptStore } from '../../../../services/fileSystemPromptStore';
import { createPromptApi } from '../../../../services/promptsApi';

function cancellation(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  if (reason instanceof Error) return reason;
  const cancelled = new Error('The request was cancelled.', { cause: reason });
  cancelled.name = 'AbortError';
  return cancelled;
}
/**
 * Mounts this package's HTTP API at `prompts`, which the folder names.
 *
 * The folder is the declaration: the build reads the base path off it and hands
 * the browser a client bound to the same segment, so the mount is stated once
 * rather than in a constant, a URL builder and a story stub that were each free
 * to drift.
 *
 * The API answers from the filesystem, environment and home the host admitted,
 * so the same route runs on the Node hub and inside a Worker.
 */
export default defineRoute(
  Effect.gen(function* () {
    const store = yield* scopedPromptStore;
    const invocation = yield* PoInvocation;
    const api = createPromptApi(store);
    return {
      ...api,
      start(context: Parameters<typeof api.start>[0]) {
        const handler = api.start(context);
        return {
          ...handler,
          async fetch(request: Request) {
            if (request.signal.aborted) throw cancellation(request.signal);
            const exit = await invocation.runExit(
              Effect.tryPromise({
                try: async () => handler.fetch(request),
                catch: (cause) => new PromptRequestFailed({ cause }),
              }).pipe(Effect.withSpan('po_prompt.request', {}, { captureStackTrace: false })),
              { signal: request.signal },
            );
            if (Exit.isSuccess(exit)) return exit.value;
            if (Cause.hasInterruptsOnly(exit.cause) && request.signal.aborted) throw cancellation(request.signal);
            if (!Cause.hasDies(exit.cause)) {
              const failure = Cause.findError(exit.cause);
              if (Result.isSuccess(failure)) {
                const error = failure.success.cause;
                throw error instanceof Error
                  ? error
                  : new Error('The prompt library could not complete that request.', { cause: error });
              }
            }
            throw new Error('The prompt library could not complete that request.', { cause: exit.cause });
          },
        };
      },
    };
  }),
);
