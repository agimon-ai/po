import { defineActivityGroup } from '@agimon-ai/po-core/native';
import { MonitorIcon } from '@agimon-ai/po-native-components';
import { createElement } from 'react';

import { COMPUTER_USE_STATUS_KEY } from '../../../../../types/computerUseApi';

/** Remote clients request control from the Desktop host through their session Activity. */
export default defineActivityGroup({
  description: 'Computer use and Live Desktop access for this session, subject to host-owner approval.',
  label: (t) => t('computerUse.activityGroup.label', 'Computer use'),
  name: 'computer-use',
  keys: 'c e',
  icon: () => createElement(MonitorIcon),
  statusKey: COMPUTER_USE_STATUS_KEY,
  hideWhenEmpty: true,
  marksBackgroundWork: false,
});
