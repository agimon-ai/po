import { defineServerCommand, PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { Cause, Effect, Exit } from 'effect';

import { NotificationOperationError } from '../../../../../dataTypes/notificationErrors';
import { notificationCommand } from '../_lib/notificationCommand';

export default defineServerCommand(
  Effect.map(PoInvocation, (invocation) => ({
    ...notificationCommand,
    async execute(...[args, execution]: Parameters<(typeof notificationCommand)['execute']>) {
      if (!args.trim()) return;
      const operation = Effect.tryPromise({
        try: async () => notificationCommand.execute(args, execution),
        catch: (cause) => new NotificationOperationError({ cause }),
      });
      const exit = await invocation.runExit(
        Effect.gen(function* () {
          let outcome: Exit.Exit<Effect.Success<typeof operation>, NotificationOperationError> | undefined;
          // The span ends with void, never the operation's value or error.
          yield* Effect.gen(function* () {
            outcome = yield* Effect.exit(operation);
            yield* Effect.annotateCurrentSpan('outcome', Exit.isSuccess(outcome) ? 'success' : 'failure');
          }).pipe(Effect.withSpan('po_notification.notify', {}, { captureStackTrace: false }));
          return yield* outcome!;
        }),
      );
      if (Exit.isFailure(exit)) {
        const error = Cause.squash(exit.cause);
        const cause = error instanceof NotificationOperationError || Cause.isUnknownError(error) ? error.cause : error;
        throw cause instanceof Error ? cause : new Error('Notification failed.', { cause });
      }
    },
  })),
);
