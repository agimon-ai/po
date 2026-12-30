import { Data } from 'effect';

export class CodexBackendNetworkError extends Data.TaggedError('CodexBackendNetworkError')<{
  readonly code?: string;
  readonly cause: unknown;
}> {}

export class CodexBackendNotReadyError extends Data.TaggedError('CodexBackendNotReadyError')<{
  readonly message: string;
}> {}

export class CodexBackendInvalidPathError extends Data.TaggedError('CodexBackendInvalidPathError')<{
  readonly path: string;
}> {}
