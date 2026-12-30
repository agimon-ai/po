import { Data } from 'effect';

export class AntigravityPoolError extends Data.TaggedError('BridgeError')<{
  readonly reason: 'CapacityExhausted';
  readonly message: string;
}> {}

export class AntigravityPoolOperationError extends Data.TaggedError('AntigravityPoolOperationError')<{
  readonly message: string;
  readonly cause?: unknown;
}> {}
