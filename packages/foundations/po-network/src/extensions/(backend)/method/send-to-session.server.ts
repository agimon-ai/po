import { defineContribution, PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { defineServerMethod, PO_SERVER_HOST_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { Cause, Effect, Exit } from 'effect';

import { SessionSendRefused } from '../../../dataTypes/SessionSendRefused';
import { sendToSessionMethod } from '../../../schemas/sendToSession';
import { sendToSession } from '../_lib/sendToSession.server';
/** Host only: the host's session service steers into another session. Optional, so other levels build nothing. */
export default defineContribution(
  Effect.gen(function* () {
    const host = yield* PO_SERVER_HOST_CONTRACT;
    const invocation = yield* PoInvocation;
    if (host.scope !== 'host') return undefined;
    return defineServerMethod(sendToSessionMethod, async (input) => {
      // steer has no cancellation protocol. Once admitted, report its actual settlement even if
      // the mount retires meanwhile; an ambiguous refusal could prompt a duplicate send.
      let pending: ReturnType<typeof sendToSession> | undefined;
      const exit = await invocation.runExit(
        Effect.gen(function* () {
          const operation = Effect.gen(function* () {
            const result = yield* Effect.exit(
              Effect.tryPromise({
                try: () => (pending = sendToSession(host.context.sessionService, input)),
                catch: (cause) => new SessionSendRefused({ cause }),
              }),
            );
            yield* Effect.annotateCurrentSpan('po.outcome', Exit.isSuccess(result) ? 'delivered' : 'refused');
            return result;
          });
          let result: Effect.Success<typeof operation> | undefined;
          yield* operation.pipe(
            Effect.tap((exit) =>
              Effect.sync(() => {
                result = exit;
              }),
            ),
            Effect.asVoid,
            Effect.withSpan('po_session.send', {}, { captureStackTrace: false }),
          );
          return yield* result!;
        }),
      );
      if (Exit.isSuccess(exit)) return exit.value;
      const [reason] = exit.cause.reasons;
      if (reason && Cause.isFailReason(reason)) throw reason.error.cause;
      if (pending !== undefined) return pending;
      throw new Error('Session delivery is no longer available.');
    });
  }),
);
