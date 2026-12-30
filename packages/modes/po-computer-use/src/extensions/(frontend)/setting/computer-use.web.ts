import { defineSettingsSection } from '@agimon-ai/po-core/web';
import { MonitorIcon } from '@agimon-ai/po-web-components';

import { computerUseSettingsSection } from '../_lib/computerUseSettings';

export default defineSettingsSection({
  ...computerUseSettingsSection,
  icon: MonitorIcon,
});
