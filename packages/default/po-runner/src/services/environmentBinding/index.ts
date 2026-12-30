import type { PoShellEnvironmentBinding, PoShellVariables, PoShellVariablesSnapshot } from '@agimon-ai/po-core/shell';
import { Effect } from 'effect';

import { EnvironmentChangedError } from '../../dataTypes/environmentChangedError';

export const ENVIRONMENT_CHANGED_MESSAGE = 'Environment changed. Start this action again.';

export function isEnvironmentChangedError(error: unknown): boolean {
  return (
    error instanceof EnvironmentChangedError ||
    (error instanceof Error && error.message === ENVIRONMENT_CHANGED_MESSAGE)
  );
}

/** Return only the non-secret binding fields so snapshots can never leak variables into metadata. */
export function pickEnvironmentBinding(binding: PoShellEnvironmentBinding): PoShellEnvironmentBinding {
  return { profileId: binding.profileId, generation: binding.generation };
}

export function sameEnvironmentBinding(
  expected: PoShellEnvironmentBinding | undefined,
  actual: PoShellEnvironmentBinding | undefined,
): boolean {
  if (!expected && !actual) return true;
  if (!expected || !actual) return false;
  return expected.profileId === actual.profileId && expected.generation === actual.generation;
}

export function assertEnvironmentBinding(
  expected: PoShellEnvironmentBinding | undefined,
  actual: PoShellEnvironmentBinding | undefined,
): void {
  if (!sameEnvironmentBinding(expected, actual)) {
    throw new EnvironmentChangedError();
  }
}

/**
 * Read the authoritative shell binding without variable values or secrets.
 * Set `allowSnapshotFallback: false` for host-managed shells so snapshots are never read.
 */
export function readShellBinding(
  provider: PoShellVariables | undefined,
  options?: { readonly allowSnapshotFallback?: boolean },
): Effect.Effect<PoShellEnvironmentBinding | undefined, Error> {
  if (!provider) return Effect.succeed(undefined);
  if (provider.binding) return provider.binding().pipe(Effect.map(pickEnvironmentBinding));
  if (options?.allowSnapshotFallback !== false && provider.snapshot) {
    return provider.snapshot().pipe(Effect.map(pickEnvironmentBinding));
  }
  return Effect.succeed(undefined);
}

/**
 * Resolve variables and their non-secret binding atomically from one transaction when supported.
 * Falls back to `variables()` with an undefined binding for older variables-only providers.
 */
export function resolveShellSnapshot(
  provider: PoShellVariables | undefined,
): Effect.Effect<{ binding?: PoShellEnvironmentBinding; variables?: Readonly<Record<string, string>> }, Error> {
  if (!provider) return Effect.succeed({});
  if (provider.snapshot) {
    return provider.snapshot().pipe(
      Effect.map((snapshot: PoShellVariablesSnapshot) => ({
        binding: pickEnvironmentBinding(snapshot),
        variables: snapshot.variables,
      })),
    );
  }
  return provider.variables().pipe(Effect.map((variables) => ({ variables })));
}
