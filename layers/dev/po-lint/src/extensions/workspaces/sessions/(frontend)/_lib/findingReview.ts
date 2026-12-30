import type { SlotDeclaration } from '@agimon-ai/po-core/web';

import type { FindingReviewAction } from '../../../../../types/findingReview';

export function parseFindingReviewAction(input: unknown): FindingReviewAction | null {
  if (typeof input !== 'object' || input === null) return null;
  const candidate = input as Record<string, unknown>;
  if (candidate.version !== 1 || typeof candidate.label !== 'string' || candidate.label.trim() === '') return null;
  return typeof candidate.open === 'function' ? (candidate as unknown as FindingReviewAction) : null;
}

export const findingReviewSlot: SlotDeclaration<FindingReviewAction> = {
  slot: 'lint.finding-review',
  description: "Offer an action that opens a finding's file in a fuller review surface.",
  parse: parseFindingReviewAction,
};
