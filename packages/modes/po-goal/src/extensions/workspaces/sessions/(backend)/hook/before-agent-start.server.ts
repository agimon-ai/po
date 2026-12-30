import { defineHook, PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { Cause, Effect, Exit } from 'effect';

import root from '../root.server';

export default defineHook(
  Effect.gen(function* () {
    const server = yield* root.tag;
    const invocation = yield* PoInvocation;
    const hook = server.hooks.find((hook) => hook.event === 'before_agent_start') as Extract<
      (typeof server.hooks)[number],
      { event: 'before_agent_start' }
    >;
    return {
      ...hook,
      async handle(...[event, context]: Parameters<typeof hook.handle>) {
        const exit = await invocation.runExit(
          Effect.tryPromise({
            try: async () => hook.handle(event, context),
            catch: () => 'Guidance unavailable' as const,
          }).pipe(Effect.withSpan('po_goal.guidance', {}, { captureStackTrace: false })),
          { signal: context.signal },
        );
        if (Exit.isSuccess(exit)) return exit.value;
        if (Cause.hasInterruptsOnly(exit.cause) && context.signal?.aborted) context.signal.throwIfAborted();
        // The host reports a failed hook and keeps the existing prompt.
        throw new Error('Goal guidance is unavailable.', { cause: exit.cause });
      },
      name: 'inject-active-goal-guidance',
      description:
        'Invalidate pending checks and reset readiness; append goal guidance only when the current goal is active.',
    };
  }),
);
