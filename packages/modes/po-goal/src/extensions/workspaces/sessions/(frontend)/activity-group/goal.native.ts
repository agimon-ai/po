import { defineActivityGroup } from '@agimon-ai/po-core/native';
import { SparklesIcon } from '@agimon-ai/po-native-components';
import { createElement } from 'react';

import { GOAL_VIEW_STATUS_KEY } from '../../../../../types/goalView';

export default defineActivityGroup({
  label: (t) => t('goal.activityGroup.label', 'Goal'),
  keys: 'g e',
  icon: () => createElement(SparklesIcon),
  statusKey: GOAL_VIEW_STATUS_KEY,
  marksBackgroundWork: false,
  hideWhenEmpty: true,
});
