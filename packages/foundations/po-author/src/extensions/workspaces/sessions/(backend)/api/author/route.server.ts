import { defineRoute, PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { Cause, Effect, Exit, Logger, Result } from 'effect';

import { AuthorServerRuntime } from '../../_lib/serverRuntime';

export default defineRoute(
  Effect.gen(function* () {
    const runtime = yield* AuthorServerRuntime;
    const invocation = yield* PoInvocation;
    const api = runtime.api;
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
              }).pipe(
                Effect.tap(() =>
                  Effect.logDebug('po_author.request_finished').pipe(
                    Effect.updateService(
                      Logger.CurrentLoggers,
                      (loggers) => new Set([...loggers].filter((logger) => logger !== Logger.defaultLogger)),
                    ),
                    // A failed diagnostic must not fail the settled request or log back into the failed exporter.
                    Effect.catchCause(() => Effect.void),
                  ),
                ),
              ),
              { signal: request.signal },
            );
            if (Exit.isSuccess(exit)) return exit.value;
            const failure = Cause.findError(exit.cause);
            if (Result.isSuccess(failure)) {
              const { error } = failure.success;
              throw error instanceof Error ? error : new Error('Request could not complete.', { cause: error });
            }
            request.signal.throwIfAborted();
            if (Cause.hasInterruptsOnly(exit.cause))
              return Response.json({ error: 'Author session is unavailable.' }, { status: 403 });
            throw new Error('Request could not complete.');
          },
        } satisfies typeof handler;
      },
    };
  }),
);
