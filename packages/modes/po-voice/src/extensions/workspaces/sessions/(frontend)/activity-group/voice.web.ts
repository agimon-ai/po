import { defineActivityGroup } from '@agimon-ai/po-core/web';
import { AudioLinesIcon } from '@agimon-ai/po-web-components';

import { voiceGlobalActivitySource } from '../_lib/voiceMediaWakeStore';

export default defineActivityGroup({
  label: (t) => t('voice.activityGroup.label', 'Voice'),
  name: 'voice',
  description: 'Session voice activity and Live connection status. Live Desktop requires separate host-owner approval.',
  keys: 'v e',
  icon: AudioLinesIcon,
  statusKey: 'po-voice',
  requiredMode: 'voice-auto',
  activeSource: voiceGlobalActivitySource,
  collapsible: false,
  marksBackgroundWork: false,
  placement: 'bottom',
});
