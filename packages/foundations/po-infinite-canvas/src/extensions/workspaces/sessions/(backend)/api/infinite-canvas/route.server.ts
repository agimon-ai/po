import { defineRoute, PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { Cause, Effect, Exit, Logger, Result } from 'effect';

import { INFINITE_CANVAS_API_BASE_PATH } from '../../../../../../constants/infiniteCanvas';
import { CANVAS_UNAVAILABLE_MESSAGE, CanvasSession } from '../../_lib/canvasSession';

/** Serves the session's canvas API, which the root owns and shares with the `canvas` namespace. */
export default defineRoute(
  Effect.gen(function* () {
    const canvas = yield* CanvasSession;
    const invocation = yield* PoInvocation;
    return {
      basePath: INFINITE_CANVAS_API_BASE_PATH,
      start() {
        if (canvas.api === undefined) throw new Error(CANVAS_UNAVAILABLE_MESSAGE);
        const app = canvas.api;
        const handler = { fetch: (request: Request) => app.fetch(request) };
        return {
          async fetch(request: Request) {
            const exit = await invocation.runExit(
              Effect.tryPromise({
                try: () => Promise.resolve(handler.fetch(request)),
                catch: (error) => ({ error }),
              }).pipe(
                Effect.tap(() =>
                  Effect.logDebug('po_infinite_canvas.request_finished').pipe(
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
            throw new Error('Request could not complete.');
          },
          close: async () => undefined,
        };
      },
    };
  }),
);
