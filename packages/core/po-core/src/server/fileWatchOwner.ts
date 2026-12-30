import type { PoFileWatchService } from '@agimon-ai/po-contract';
import { BACKGROUND_CONTEXT, withCancel } from '@agimon-ai/po-contract/context';
import { type ExecutionEnv, FileError, type FileChange } from '@agimon-ai/po-contract/env';

import type { PoServerScopeService } from '../schemas/serverScope';

// Keep the host callback independent of the owner once the subscription closes.
function delivery(listener: ((change: FileChange) => void) | undefined) {
  return {
    close() {
      listener = undefined;
    },
    emit: (change: FileChange) => listener?.(change),
  };
}

export function createFileWatchFactory(env: ExecutionEnv) {
  return {
    forCaller(_caller: string, active: () => boolean, own: PoServerScopeService['own']): PoFileWatchService {
      let disposed = false;
      const releases = new Set<() => Promise<void>>();
      const live = () => !disposed && active();
      async function releaseAll() {
        const results = await Promise.allSettled([...releases].map((release) => release()));
        const failures = results.filter((result) => result.status === 'rejected');
        if (failures.length)
          throw new AggregateError(
            failures.map((failure) => failure.reason),
            'File watch cleanup failed',
          );
      }
      own(() => {
        disposed = true;
        return releaseAll();
      });
      return {
        releaseAll,
        async watch(targets, onChange, context) {
          if (!live()) throw new Error('File watch grant expired.');
          const request = withCancel(context);
          const open = () => live() && !request.context.abortSignal?.aborted;
          const callback = delivery((change) => {
            if (open()) onChange(change);
          });
          let completion: Promise<void> | undefined;
          // Register before entering the host. Even reentrant release owns the eventual handle.
          function release() {
            if (!completion) {
              callback.close();
              completion = Promise.resolve()
                .then(async () => {
                  const result = await pending;
                  if (result.ok) await result.value.stop(BACKGROUND_CONTEXT);
                })
                .finally(() => releases.delete(release));
              request.cancel();
            }
            return completion;
          }
          releases.add(release);
          const pending = (async () => env.watch(targets, callback.emit, request.context))();
          let acquired = false;
          try {
            const result = await pending;
            if (!result.ok) return result;
            if (!open()) {
              await release();
              return {
                ok: false,
                error: new FileError({ code: 'aborted', message: 'File watch acquisition cancelled.' }),
              };
            }
            acquired = true;
            return {
              ok: true,
              value: { mode: result.value.mode, release, stop: release, [Symbol.asyncDispose]: release },
            };
          } finally {
            if (!acquired) {
              callback.close();
              releases.delete(release);
            }
          }
        },
      };
    },
  };
}
