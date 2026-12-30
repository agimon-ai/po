import type { PoHeadlessHook } from '@agimon-ai/po-core/headless';
import { defineHook, PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { Cause, Effect, Exit } from 'effect';

import sessionRoot from '../root.server';

export default defineHook(
  Effect.gen(function* () {
    const session = yield* sessionRoot.tag;
    const invocation = yield* PoInvocation;
    const hook = session.hooks.find(
      (entry) => entry.event === 'before_agent_start',
    ) as PoHeadlessHook<'before_agent_start'>;
    return {
      ...hook,
      async handle(...[event, context]: Parameters<typeof hook.handle>) {
        const exit = await invocation.runExit(
          Effect.tryPromise({
            try: async () => hook.handle(event, context),
            catch: () => 'Guidance unavailable' as const,
          }).pipe(Effect.withSpan('po_help.guidance', {}, { captureStackTrace: false })),
          { signal: context.signal },
        );
        if (Exit.isSuccess(exit)) return exit.value;
        if (Cause.hasInterruptsOnly(exit.cause) && context.signal?.aborted) context.signal.throwIfAborted();
        // The host reports a failed hook and keeps the existing prompt.
        throw new Error('Help guidance is unavailable.', { cause: exit.cause });
      },
      name: 'help-mode-guidance',
      description: 'In Help mode, append Help guidance to the mode section sent after the history.',
    };
  }),
);
