import { defineSettingsPanel } from '@agimon-ai/po-core/web';
import { ShieldIcon } from '@agimon-ai/po-web-components';

import { DesktopPermissionsPanel } from './_components/DesktopPermissionsPanel';
import { pluginLogo } from './_components/pluginLogo';

export default defineSettingsPanel({
  label: 'permissions',
  pluginPage: 'Computer use',
  logo: pluginLogo,
  detail: 'what Po may do on this Mac',
  order: 46,
  icon: ShieldIcon,
  component: DesktopPermissionsPanel,
});
