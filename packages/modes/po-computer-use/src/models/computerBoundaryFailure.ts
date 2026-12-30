import { ComputerBoundaryFailure } from '../dataTypes/computerBoundaryFailure';
export function computerBoundaryFailure(cause: unknown): ComputerBoundaryFailure {
  if (cause instanceof ComputerBoundaryFailure) return cause;
  return new ComputerBoundaryFailure({ cause: cause instanceof Error ? cause : new Error(String(cause)) });
}

/** The original Error behind a {@link ComputerBoundaryFailure}; any other value is returned unchanged. */
export function computerBoundaryCause(error: unknown): unknown {
  return error instanceof ComputerBoundaryFailure ? error.cause : error;
}

/** Promise rejection handler that restores the original rejection value. */
export function rethrowComputerCause(error: unknown): never {
  throw computerBoundaryCause(error);
}
