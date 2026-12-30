import { Data } from 'effect';

export class DelegationClaimError extends Data.TaggedError('DelegationClaimError')<{ readonly cause: unknown }> {}
