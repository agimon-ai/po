import { PO_HELP_WHEN } from '@agimon-ai/po-core/help';
import { defineContribution, PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { PO_PACKAGE_RESOURCE_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { Cause, Effect, Exit, Result } from 'effect';

import { ReadHelpError } from '../../../../../dataTypes/ReadHelpError';

export default defineContribution(
  Effect.gen(function* () {
    const resources = yield* PO_PACKAGE_RESOURCE_CONTRACT;
    const invocation = yield* PoInvocation;
    return {
      name: 'help-how-to-lang',
      description:
        "Add or change Po's translated text: inline English fallbacks, the English catalog, the po/lang service and language packs under layers/lang.",
      when: PO_HELP_WHEN,
      kind: 'skill' as const,
      path: resources.path(import.meta.url, 'src/prompts/help-how-to-lang/SKILL.md'),
      async read() {
        let outcome!: Result.Result<Awaited<ReturnType<typeof resources.read>>, ReadHelpError>;
        const exit = await invocation.runExit(
          Effect.tryPromise({
            try: () => resources.read(import.meta.url, 'src/prompts/help-how-to-lang/SKILL.md'),
            catch: (cause) => new ReadHelpError({ cause }),
          }).pipe(
            Effect.result,
            Effect.map((result) => {
              outcome = result;
            }),
            Effect.withSpan('po_lang.read_help'),
          ),
        );
        if (Exit.isFailure(exit)) {
          if (Cause.hasInterruptsOnly(exit.cause)) throw new Error('Operation aborted');
          throw new Error('Operation failed.', { cause: exit.cause });
        }
        if (Result.isFailure(outcome)) {
          const { cause } = outcome.failure;
          throw cause instanceof Error ? cause : new Error('Language guide read failed.', { cause });
        }
        return outcome.success;
      },
    };
  }),
);
