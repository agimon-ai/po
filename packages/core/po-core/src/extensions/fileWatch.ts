import type { PoFileWatchLease, PoFileWatchService } from '@agimon-ai/po-contract';
import { type Context, withAbortSignal } from '@agimon-ai/po-contract/context';
import type { FileChange, FileError, WatchTarget } from '@agimon-ai/po-contract/env';
import { Effect, Scope } from 'effect';

/** Acquire a logical subscription for this scope, draining even a late acquisition on interruption. */
export function watchFilesScoped(
  service: PoFileWatchService,
  targets: readonly WatchTarget[],
  onChange: (change: FileChange) => void,
  context: Context,
): Effect.Effect<PoFileWatchLease, FileError, Scope.Scope> {
  return Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const controller = new AbortController();
      const request = withAbortSignal(controller.signal, context);
      let closed = false;
      const pending = service.watch(
        targets,
        (change) => {
          if (!closed && !request.abortSignal?.aborted) onChange(change);
        },
        request,
      );
      // Only the wait is interruptible. Cleanup owns the pending promise until the scope takes over.
      const result = yield* restore(Effect.promise(() => pending)).pipe(
        Effect.onInterrupt(() =>
          Effect.promise(async () => {
            controller.abort();
            const late = await pending;
            if (late.ok) await late.value.release();
          }),
        ),
      );
      if (!result.ok) return yield* Effect.fail(result.error);

      let completion: Promise<void> | undefined;
      const release = () => {
        closed = true;
        return (completion ??= result.value.release());
      };
      // A workspace cache can outlive its caller. Release needs no session services.
      yield* Scope.addFinalizer(yield* Effect.scope, Effect.promise(release));
      return { mode: result.value.mode, release, stop: release, [Symbol.asyncDispose]: release };
    }),
  );
}
