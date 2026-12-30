import { defineRoute, PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { Cause, Effect, Exit, Logger, Result } from 'effect';

import { createCodeReviewApi } from '../../../../../../services/codeReviewApi';
import root from '../../root.server';

/** Mounts the session's `lint` API: the cockpit's requests about review findings. */
export default defineRoute(
  Effect.gen(function* () {
    const runtime = yield* root.tag;
    const invocation = yield* PoInvocation;
    const api = createCodeReviewApi(() => runtime.runtime());
    return {
      ...api,
      start(context: Parameters<typeof api.start>[0]) {
        const handler = api.start(context);
        return {
          ...handler,
          async fetch(request, admittedMember) {
            const exit = await invocation.runExit(
              Effect.tryPromise({
                try: () => Promise.resolve(handler.fetch(request, admittedMember)),
                catch: (error) => ({ error }),
              }),
              { signal: request.signal },
            );
            if (Exit.isSuccess(exit)) {
              // Diagnostics cannot change an already settled response or retry the handler.
              void Promise.resolve()
                .then(() =>
                  invocation.runExit(
                    Effect.logDebug('po_lint.request_finished').pipe(
                      Effect.updateService(
                        Logger.CurrentLoggers,
                        (loggers) => new Set([...loggers].filter((logger) => logger !== Logger.defaultLogger)),
                      ),
                    ),
                    { signal: request.signal },
                  ),
                )
                // Drop the optional diagnostic rather than retrying or reporting through the same failed channel.
                .catch(() => undefined);
              return exit.value;
            }
            const failure = Cause.findError(exit.cause);
            if (Result.isSuccess(failure)) {
              const { error } = failure.success;
              throw error instanceof Error ? error : new Error('Request could not complete.', { cause: error });
            }
            // The package API maps the original abort reason by identity to HTTP 499.
            request.signal.throwIfAborted();
            throw new Error('Request could not complete.');
          },
        } satisfies typeof handler;
      },
    };
  }),
);
