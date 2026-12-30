import type { SlotDeclaration } from '@agimon-ai/po-core/web';

import type { MarkdownMediaReviewContribution } from './markdownMedia';

/** Filled by the Author mode; any Markdown host reads it through `markdownMediaReview`. */
export const markdownMediaReviewSlot = {
  slot: 'author.media-review',
  description: 'Provide the viewer action that opens an image or diagram from Markdown for annotation and feedback.',
  parse: (input: unknown): MarkdownMediaReviewContribution | null => {
    if (input === null || typeof input !== 'object') return null;
    const value = input as Partial<MarkdownMediaReviewContribution>;
    return value.version === 1 && typeof value.panel === 'function' ? (value as MarkdownMediaReviewContribution) : null;
  },
} satisfies SlotDeclaration<MarkdownMediaReviewContribution>;
