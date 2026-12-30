import { defineActivityGroup } from '@agimon-ai/po-core/web';
import { SparklesIcon } from '@agimon-ai/po-web-components';

import { GOAL_VIEW_STATUS_KEY } from '../../../../../types/goalView';

export default defineActivityGroup({
  label: (t) => t('goal.activityGroup.label', 'Goal'),
  keys: 'g e',
  icon: SparklesIcon,
  statusKey: GOAL_VIEW_STATUS_KEY,
  marksBackgroundWork: false,
  hideWhenEmpty: true,
});
