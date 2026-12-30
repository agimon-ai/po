import type { SlotDeclaration } from '@agimon-ai/po-core/native';

import type { ReviewDetailFill } from '../../../../../types/reviewDetail';

export function parseReviewDetailFill(input: unknown): ReviewDetailFill | null {
  if (typeof input !== 'object' || input === null) return null;
  const candidate = input as Record<string, unknown>;
  if (candidate.version !== 1 || typeof candidate.reviewerId !== 'string' || !candidate.reviewerId) return null;
  return typeof candidate.component === 'function' ||
    (typeof candidate.component === 'object' && candidate.component !== null)
    ? (candidate as unknown as ReviewDetailFill)
    : null;
}

export const reviewDetailSlot: SlotDeclaration<ReviewDetailFill> = {
  slot: 'review.detail',
  description: "A reviewer's own detail view for its findings inside the Review tab, keyed by reviewerId.",
  parse: parseReviewDetailFill,
};
