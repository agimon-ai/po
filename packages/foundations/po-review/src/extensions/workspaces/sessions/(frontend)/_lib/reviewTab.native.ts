import type { TransientTab, WebPluginSlotProps } from '@agimon-ai/po-core/native';
import { createElement } from 'react';

import { ReviewTabPanel } from '../fill/_components/ReviewTab.native';

export const REVIEW_TAB_ID = 'review-review-tab';

/** The Review tab, optionally focused on one item (from a notice or the descriptor's focus). */
export function reviewTab(focusId?: string): TransientTab {
  const panel = (props: WebPluginSlotProps) =>
    createElement(ReviewTabPanel, { ...props, ...(focusId ? { focusId } : {}) });
  return {
    id: REVIEW_TAB_ID,
    label: 'Review',
    translateLabel: (t) => t('review.tab.title', 'Review'),
    panel,
    replaceOnOpen: true,
  };
}
