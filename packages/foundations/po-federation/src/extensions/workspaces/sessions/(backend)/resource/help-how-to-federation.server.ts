import { PO_HELP_WHEN } from '@agimon-ai/po-core/help';
import { defineContribution, PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { PO_PACKAGE_RESOURCE_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { Cause, Effect, Exit, Result } from 'effect';

export default defineContribution(
  Effect.gen(function* () {
    const resources = yield* PO_PACKAGE_RESOURCE_CONTRACT;
    const invocation = yield* PoInvocation;
    return {
      name: 'help-how-to-federation',
      description:
        'Use @agimon-ai/po-federation: Federation grant, replay, feed and home-access stores shared by the Po remote gateway and Cloud.',
      when: PO_HELP_WHEN,
      kind: 'skill' as const,
      path: resources.path(import.meta.url, 'src/prompts/help-how-to-federation/SKILL.md'),
      async read() {
        let outcome!: Result.Result<
          Awaited<ReturnType<typeof resources.read>>,
          { readonly _tag: 'FederationHelpFailure'; readonly cause: unknown }
        >;
        const exit = await invocation.runExit(
          Effect.tryPromise({
            try: () => resources.read(import.meta.url, 'src/prompts/help-how-to-federation/SKILL.md'),
            catch: (cause) => ({ _tag: 'FederationHelpFailure' as const, cause }),
          }).pipe(
            Effect.result,
            Effect.map((result) => {
              outcome = result;
            }),
            Effect.withSpan('po_federation.read_help'),
          ),
        );
        if (Exit.isFailure(exit)) {
          if (Cause.hasInterruptsOnly(exit.cause)) throw new Error('Operation aborted');
          throw new Error('Operation failed.', { cause: exit.cause });
        }
        if (Result.isFailure(outcome)) {
          const error = outcome.failure.cause;
          throw error instanceof Error ? error : new Error('Federation help failed.', { cause: error });
        }
        return outcome.success;
      },
    };
  }),
);
