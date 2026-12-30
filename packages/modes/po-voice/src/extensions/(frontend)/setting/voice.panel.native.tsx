import { defineSettingsPanel } from '@agimon-ai/po-core/native';

import { VoicePanel } from './_components/VoiceSettings.native';

export default defineSettingsPanel({
  label: 'Voice',
  detail: 'Talk with Po in two ways. Pick what new sessions start with.',
  component: VoicePanel,
});
