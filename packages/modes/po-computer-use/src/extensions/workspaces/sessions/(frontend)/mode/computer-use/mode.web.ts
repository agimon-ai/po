import { defineModeFile } from '@agimon-ai/po-core/web';
import { MonitorIcon } from '@agimon-ai/po-web-components';

import { COMPUTER_USE_MODE_ID, COMPUTER_USE_MODE_STATUS_KEY } from '../../../../../../types/computerUseApi';

export default defineModeFile({
  name: 'computer use',
  modeId: COMPUTER_USE_MODE_ID,
  keys: 'c e',
  icon: MonitorIcon,
  statusKey: COMPUTER_USE_MODE_STATUS_KEY,
  hideWhenMissing: true,
  order: 70,
});
