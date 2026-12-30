import { defineSettingsPanel } from '@agimon-ai/po-core/web';

import { pluginLogo } from './_components/pluginLogo';
import { VoiceDevicesPanel } from './_components/VoiceDevicesPanel';

export default defineSettingsPanel({
  label: 'Voice devices',
  logo: pluginLogo,
  detail: 'Authorized host',
  order: 61,
  localOnly: true,
  component: VoiceDevicesPanel,
});
