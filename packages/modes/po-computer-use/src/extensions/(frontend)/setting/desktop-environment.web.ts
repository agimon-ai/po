import { defineSettingsSection } from '@agimon-ai/po-core/web';
import { ShieldIcon } from '@agimon-ai/po-web-components';

import { desktopEnvironmentSettingsSection } from '../_lib/desktopEnvironmentSettings';

export default defineSettingsSection({
  ...desktopEnvironmentSettingsSection,
  icon: ShieldIcon,
});
