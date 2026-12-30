import { Effect } from 'effect';

import { runWithHostTelemetry } from '../hostTelemetry';
import type { FollowOptionalInput } from './type';

const MISSING_MODULE_CODES = new Set(['ERR_MODULE_NOT_FOUND', 'MODULE_NOT_FOUND']);
// Same fallback the server scope uses for its own notices when the host supplies none.
const warn = (error: Error): void => runWithHostTelemetry(undefined, Effect.logWarning(error.message, error));

/** True only when `error` says `packageName` itself is not installed, not that something inside it failed. */
export function isMissingPackage(error: unknown, packageName: string): boolean {
  if (!(error instanceof Error)) return false;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' && MISSING_MODULE_CODES.has(code) && error.message.includes(packageName);
}

/**
 * Follows a service contract from an optional package. When the package is absent nothing attaches, so its
 * dependents add no tools for it. Returns a stop function at once; the follow begins after the load settles.
 */
export function followOptional<TModule, TService>(input: FollowOptionalInput<TModule, TService>): () => void {
  let stopped = false;
  let stop: (() => void) | undefined;
  input.load().then(
    (module) => {
      if (!stopped) stop = input.scope.follow(input.contract(module), input.attach);
    },
    (error: unknown) => {
      if (stopped || isMissingPackage(error, input.packageName)) return;
      (input.onError ?? warn)(
        error instanceof Error
          ? error
          : new Error(`Optional package ${input.packageName} failed to load.`, { cause: error }),
      );
    },
  );
  return () => {
    stopped = true;
    stop?.();
  };
}
