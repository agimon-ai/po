import { t } from '@agimon-ai/po-core/web';
import { defineFill, type WebPluginSlotProps } from '@agimon-ai/po-core/web';

import { reviewTab } from '../_components/GitReviewPanel';
import { focusReviewFile } from '../_lib/gitReviewStore';

/** Lets code review findings open this checkout's diff review on their file. */
export default defineFill({
  slot: 'lint.finding-review',
  id: 'git-review',
  data: {
    version: 1 as const,
    label: t('git.ui.openInReview', 'Open in review'),
    open: (props: WebPluginSlotProps, path: string) => {
      if (props.sessionId === null) return;
      focusReviewFile(props.sessionId, path);
      props.openTransientTab(reviewTab());
    },
  },
});
