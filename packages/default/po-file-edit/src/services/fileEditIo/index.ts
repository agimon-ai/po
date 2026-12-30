import type { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { Cause, Context, Effect, Exit, Logger, References } from 'effect';

import { FileEditFailure } from '../../dataTypes/fileEditErrors';

// These storage ports cannot cancel in-flight work. Even a failed sibling must
// wait for an admitted capture to release its handle before stores are cleared.
export function fileIo<A>(work: () => Promise<A>) {
  return Effect.uninterruptible(Effect.tryPromise({ try: work, catch: (cause) => new FileEditFailure({ cause }) }));
}

export async function runFileEdit<A, E>(
  invocation: PoInvocation['Service'] | undefined,
  program: Effect.Effect<A, E>,
): Promise<A> {
  const runner = invocation ?? { runExit: Effect.runPromiseExitWith(Context.make(References.MinimumLogLevel, 'Info')) };
  const exit = await runner.runExit(program);
  if (Exit.isSuccess(exit)) return exit.value;
  const error = Cause.squash(exit.cause);
  throw error instanceof FileEditFailure ? error.cause : error;
}

/** Timeline diagnostics must not expose malformed contents or lock paths. */
export function timelineWarning(invocation?: PoInvocation['Service']) {
  return () => {
    void invocation
      ?.runExit(
        Effect.logWarning('po_file_edit.timeline_warning').pipe(
          Effect.updateService(
            Logger.CurrentLoggers,
            (loggers) => new Set([...loggers].filter((logger) => logger !== Logger.defaultLogger)),
          ),
        ),
      )
      .catch(() => undefined);
  };
}
