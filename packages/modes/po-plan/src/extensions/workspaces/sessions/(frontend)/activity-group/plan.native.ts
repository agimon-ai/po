import { defineActivityGroup } from '@agimon-ai/po-core/native';
import { FileIcon } from '@agimon-ai/po-native-components';
import { createElement } from 'react';

import { PLAN_STATUS_KEY } from '../../../../../types/planApi';

// Keyed off the saved plan rather than the mode because the plan remains useful
// while it is being implemented after the read-only mode exits.
export default defineActivityGroup({
  label: (t) => t('plan.activityGroup.label', 'Plan'),
  name: 'plan',
  keys: 'p e',
  icon: () => createElement(FileIcon),
  statusKey: PLAN_STATUS_KEY,
  marksBackgroundWork: false,
});
