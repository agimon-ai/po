import { defineFill, type HomeAttentionCountSource } from '@agimon-ai/po-core/web';

import { homeFeedback } from '../../workspaces/sessions/(frontend)/_lib/feedbackActivityModel';
import {
  feedbackActivity,
  feedbackActivitySource,
} from '../../workspaces/sessions/(frontend)/_lib/feedbackActivityStore';
import { HomeFeedbackFill } from '../../workspaces/sessions/(frontend)/fill/_components/HomeFeedbackFill';

export default defineFill({
  component: HomeFeedbackFill,
  data: {
    subscribe: feedbackActivitySource.subscribe,
    getSnapshot: () => homeFeedback(feedbackActivity.store.state).length,
  } satisfies HomeAttentionCountSource,
});
