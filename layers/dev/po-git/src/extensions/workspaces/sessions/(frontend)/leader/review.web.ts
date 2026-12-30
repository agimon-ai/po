import { t } from '@agimon-ai/po-core/web';
import { defineLeaderBinding } from '@agimon-ai/po-core/web';

import { reviewTab } from '../_components/GitReviewPanel';

export default defineLeaderBinding({
  path: [
    // The shared g prefix must keep the existing Goal group's label.
    { key: 'g', label: 'goal' },
    {
      key: 'd',
      label: t('git.leader.diff', 'diff'),
      detail: t('git.ui.reviewThisCheckoutSChanges', 'review this checkout’s changes'),
    },
  ],
  run: (context) => context.openTransientTab(reviewTab()),
});
