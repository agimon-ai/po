import { defineActivityGroup } from '@agimon-ai/po-core/native';
import { MessageIcon } from '@agimon-ai/po-native-components';
import { createElement } from 'react';

import {
  presentation,
  feedbackActivitySource,
} from '../../workspaces/sessions/(frontend)/_lib/feedbackActivityStore.native';

export default defineActivityGroup({
  label: (t) => t('userFeedback.activityGroup.label', 'Questions'),
  keys: 'g q',
  icon: () => createElement(MessageIcon),
  attentionCountSource: presentation.attentionCountSource,
  activeSource: feedbackActivitySource,
  marksBackgroundWork: false,
  collapsible: false,
  hideWhenEmpty: true,
  order: 6,
});
