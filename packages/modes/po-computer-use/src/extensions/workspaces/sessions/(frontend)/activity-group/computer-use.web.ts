import { defineActivityGroup } from '@agimon-ai/po-core/web';
import { MonitorIcon } from '@agimon-ai/po-web-components';

import { COMPUTER_USE_STATUS_KEY } from '../../../../../types/computerUseApi';

export default defineActivityGroup({
  name: 'computer-use',
  keys: 'c e',
  statusKey: COMPUTER_USE_STATUS_KEY,
  hideWhenEmpty: true,
  marksBackgroundWork: false,
  description: 'Computer use and Live Desktop access for this session, subject to host-owner approval.',
  label: (t) => t('computerUse.activityGroup.label', 'Computer use'),
  icon: MonitorIcon,
});
