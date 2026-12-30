import { runAtBoundary } from '@agimon-ai/po-core/childRuntime';
import type { PoCodemodeRun } from '@agimon-ai/po-core/codemode';
import { Cause, Effect, Exit } from 'effect';

import { BrowserProviderFailure } from '../../dataTypes/browseErrors';
import { BROWSER_ACCESS } from '../browserNamespace/access';
import type { PoBrowseService, PoBrowseSession } from './type';

/** Offers a session's browser to other extensions as a typed facade that drives pages and captures CSV downloads */
export function createBrowseService(
  bindSession: (run: PoCodemodeRun) => PoBrowseSession,
  inspectOwnedPageMeta: PoBrowseService['inspectOwnedPageMeta'] = async () => undefined,
): PoBrowseService {
  return { bind: (run) => bindSession(run), resolveAccess: BROWSER_ACCESS.resolve, inspectOwnedPageMeta };
}

// Promise-only host and provider callbacks have no PoInvocation. The core boundary
// owns execution; interrupt just this invocation when its external lifetime ends.
export async function runProvider<A, E>(task: Effect.Effect<A, E>, signal?: AbortSignal): Promise<A> {
  const program = signal
    ? Effect.withFiber<A, E>((fiber) => {
        if (signal.aborted) return Effect.interrupt;
        const abort = () => fiber.interruptUnsafe();
        signal.addEventListener('abort', abort, { once: true });
        return task.pipe(Effect.ensuring(Effect.sync(() => signal.removeEventListener('abort', abort))));
      })
    : task;
  const exit = await runAtBoundary(Effect.exit(program)).catch((error: unknown) => {
    if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new Error(String(signal.reason));
    throw error instanceof Error ? error : new Error(String(error));
  });
  if (Exit.isSuccess(exit)) return exit.value;
  if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new Error(String(signal.reason));
  const failure = Cause.squash(exit.cause);
  const error = failure instanceof BrowserProviderFailure || Cause.isUnknownError(failure) ? failure.cause : failure;
  throw error instanceof Error ? error : new Error(String(error));
}
