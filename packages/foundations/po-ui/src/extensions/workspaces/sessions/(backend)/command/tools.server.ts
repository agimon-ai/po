import type { PoHeadlessCommand } from '@agimon-ai/po-core/headless';
import { PO_LANG_CONTRACT, PO_PERSON_LOCALE_CONTRACT } from '@agimon-ai/po-core/locale';
import { defineServerCommand, PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { PO_SERVER_SCOPE_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { Cause, Effect, Exit, Result } from 'effect';

import { UiOperationError } from '../../../../../dataTypes/UiOperationError';
import { createToolsCommand } from '../_lib/sessionInventory';

// Language and locale are optional and may rebind while the session runs, so read them per lookup.
export default defineServerCommand(
  Effect.gen(function* () {
    const scope = yield* PO_SERVER_SCOPE_CONTRACT;
    const invocation = yield* PoInvocation;
    const command = createToolsCommand(
      (key, fallback) =>
        scope.resolve(PO_LANG_CONTRACT)?.t(scope.resolve(PO_PERSON_LOCALE_CONTRACT)?.read(), key, fallback) ?? fallback,
    );
    return {
      ...command,
      async execute(_args, execution) {
        let outcome!: Result.Result<void, UiOperationError | Cause.UnknownError>;
        const exit = await invocation.runExit(
          command.execute(execution).pipe(
            Effect.result,
            Effect.map((result) => {
              outcome = result;
            }),
            Effect.withSpan('po_ui.tools'),
          ),
        );
        if (Exit.isFailure(exit)) {
          if (Cause.hasInterruptsOnly(exit.cause)) throw new Error('Operation aborted');
          throw new Error('Operation failed.', { cause: exit.cause });
        }
        if (Result.isFailure(outcome)) {
          const cause = outcome.failure.cause;
          throw cause instanceof Error ? cause : new Error('Operation failed.', { cause });
        }
        return outcome.success;
      },
    } satisfies PoHeadlessCommand;
  }),
);
