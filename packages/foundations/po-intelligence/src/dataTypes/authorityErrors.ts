import { Data } from 'effect';

export type IntelligenceAuthorityErrorCode =
  | 'missing-hosted-credentials'
  | 'invalid-authority-context'
  | 'invalid-partition'
  | 'lane-audience-mismatch'
  | 'missing-destination'
  | 'invalid-seat-binding'
  | 'destination-denied'
  | 'expired-item'
  | 'revoked-authority'
  | 'cross-partition-access'
  | 'empty-destination-intersection'
  | 'fork-context-blocked';

/** Typed authority error emitted when an isolation or pre-inference barrier check fails closed. */
export class IntelligenceAuthorityError extends Data.TaggedError('IntelligenceAuthorityError')<{
  readonly code: IntelligenceAuthorityErrorCode;
  readonly message: string;
}> {}
