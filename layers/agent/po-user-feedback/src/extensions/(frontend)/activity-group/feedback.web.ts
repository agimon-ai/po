import { defineActivityGroup } from '@agimon-ai/po-core/web';
import { MessageIcon } from '@agimon-ai/po-web-components';

import { presentation, feedbackActivitySource } from '../../workspaces/sessions/(frontend)/_lib/feedbackActivityStore';

export default defineActivityGroup({
  label: (t) => t('userFeedback.activityGroup.label', 'Questions'),
  keys: 'g q',
  icon: MessageIcon,
  attentionCountSource: presentation.attentionCountSource,
  activeSource: feedbackActivitySource,
  marksBackgroundWork: false,
  collapsible: false,
  hideWhenEmpty: true,
  order: 6,
});
