import { Data } from 'effect';

/** A plan operation failed. `cause` keeps the original host error so the ABI can rethrow it unchanged. */
export class PlanFailure extends Data.TaggedError('PlanFailure')<{
  readonly message: string;
  readonly cause?: unknown;
}> {}
