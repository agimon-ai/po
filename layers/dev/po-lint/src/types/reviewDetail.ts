import type { ComponentType } from 'react';

/** Props a reviewer's detail view receives inside the Review tab. */
export interface ReviewDetailProps {
  readonly sessionId: string;
  /** Escalation the detail is shown for, when it is shown under Needs you. */
  readonly escalationId?: string;
  readonly fingerprints: readonly string[];
}

/**
 * Data a reviewer package puts in the `review.detail` slot: a detail view for its own findings,
 * keyed by `reviewerId`. Kept local to this package so plugins never import each other.
 */
export interface ReviewDetailFill {
  readonly version: 1;
  readonly reviewerId: string;
  readonly component: ComponentType<ReviewDetailProps>;
}
