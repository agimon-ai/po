import { defineModeFile } from '@agimon-ai/po-core/web';
import { AudioLinesIcon } from '@agimon-ai/po-web-components';

import { requestDefaultLive } from '../../_lib/liveStart';

export default defineModeFile({
  name: 'voice',
  modeId: 'voice-auto',
  keys: 'v e',
  icon: AudioLinesIcon,
  statusKey: 'po-voice',
  activate: requestDefaultLive,
  order: 60,
});
