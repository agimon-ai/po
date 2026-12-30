import { RunnerBoundaryFailure } from '../dataTypes/runnerBoundaryFailure';
export function runnerBoundaryFailure(cause: unknown): RunnerBoundaryFailure {
  return cause instanceof RunnerBoundaryFailure ? cause : new RunnerBoundaryFailure({ cause });
}

/** Ports that always surfaced an Error keep doing so: other rejection values become an Error with their text. */
export function runnerErrorFailure(cause: unknown): RunnerBoundaryFailure {
  return runnerBoundaryFailure(cause instanceof Error ? cause : new Error(String(cause)));
}

/** The original value behind a {@link RunnerBoundaryFailure}; any other value is returned unchanged. */
export function runnerBoundaryCause(error: unknown): unknown {
  return error instanceof RunnerBoundaryFailure ? error.cause : error;
}

/** Promise rejection handler that restores the original rejection value. */
export function rethrowRunnerCause(error: unknown): never {
  throw runnerBoundaryCause(error);
}
