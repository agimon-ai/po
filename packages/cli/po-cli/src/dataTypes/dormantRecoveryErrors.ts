import { Data } from 'effect';

export class DormantRecoveryError extends Data.TaggedError('DormantRecoveryError')<{
  readonly status: 400 | 404 | 409 | 422 | 503;
  readonly message: string;
  readonly cause?: unknown;
}> {}
