import { defineActivityGroup } from '@agimon-ai/po-core/native';
import { ShieldIcon } from '@agimon-ai/po-native-components';
import { createElement } from 'react';

import { REVIEW_NOTICE_KIND } from '../../../../../constants/reviewActivity';
import { reviewActivitySource, reviewAttentionSource } from '../_lib/reviewStore.native';
import { reviewTab } from '../_lib/reviewTab.native';

/**
 * The one Review card, owned by po-review for every reviewer (code, story, goal and future ones). The
 * filename is the group name and the slot reviewer bodies fill: `activity.review`. The heading, c r and
 * a review notice open the Review tab.
 */
export default defineActivityGroup({
  label: (t) => t('review.activityGroup.label', 'Review'),
  keys: 'c r',
  icon: () => createElement(ShieldIcon),
  activeSource: reviewActivitySource,
  attentionCountSource: reviewAttentionSource,
  noticeRefKinds: [REVIEW_NOTICE_KIND],
  transientTab: () => reviewTab(),
  resolveTransientTab: async ({ descriptor }) => {
    const focus = (descriptor as { params?: { focus?: unknown } }).params?.focus;
    return { status: 'resolved', tab: reviewTab(typeof focus === 'string' ? focus : undefined) };
  },
});
