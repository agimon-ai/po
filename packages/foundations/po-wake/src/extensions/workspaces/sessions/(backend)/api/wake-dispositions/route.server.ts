import type { PoApiContext, PoApiHandler, PoSessionStarter } from '@agimon-ai/po-core/packageApi';
import { defineRoute, PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { Cause, Effect, Exit, Result } from 'effect';

import {
  WAKE_DISPOSITIONS_API_BASE_PATH,
  createWakeDispositionsApiHandler,
} from '../../../../../../services/wakeDispositionsApi';
import { WAKE_ROOT_CONTRACT } from '../../../../../../services/wakeRoot/type';

/**
 * Session-scoped authenticated backend API for owner-only wake dispositions (`/dismiss`, `/snooze`).
 *
 * Reads the host-bound `root.opportunities` store from `WAKE_ROOT_CONTRACT` and fails closed with
 * `503 store_unavailable` when DB storage is not bound.
 */
export default defineRoute(
  Effect.gen(function* () {
    const root = yield* WAKE_ROOT_CONTRACT;
    const invocation = yield* PoInvocation;
    return {
      basePath: WAKE_DISPOSITIONS_API_BASE_PATH,
      start(context: PoApiContext): PoApiHandler {
        const owner =
          context.workspaceId && context.sessionId
            ? { workspaceId: context.workspaceId, sessionId: context.sessionId }
            : undefined;
        const handler = createWakeDispositionsApiHandler({
          owner,
          startedBy: context.startedBy,
          getStore: () => root.opportunities,
        });
        return {
          async fetch(request: Request, admittedMember?: PoSessionStarter) {
            const exit = await invocation.runExit(
              Effect.tryPromise({
                try: () => Promise.resolve(handler.fetch(request, admittedMember)),
                catch: (error) => ({ error }),
              }),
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
          close: () => handler.close(),
        };
      },
    };
  }),
);
