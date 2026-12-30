import type { ComponentType } from 'react';

/*
 * The `review.detail` slot contract this plugin fills. Plugins never import each
 * other, so this mirrors `@agimon-ai/po-review`'s `reviewDetail.ts`.
 */

/** Props a reviewer's detail view receives inside the Review tab. */
export interface ReviewDetailProps {
  readonly sessionId: string;
  /** Escalation the detail is shown for, when it is shown under Needs you. */
  readonly escalationId?: string;
  readonly fingerprints: readonly string[];
}

/** Data a reviewer package puts in the `review.detail` slot. */
export interface ReviewDetailFill {
  readonly version: 1;
  readonly reviewerId: string;
  readonly component: ComponentType<ReviewDetailProps>;
}
