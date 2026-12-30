import { t } from '@agimon-ai/po-core/native';
import { defineSettingsPanel } from '@agimon-ai/po-core/native';

import { DesktopPermissionsPanel } from './_components/DesktopPermissionsPanel.native';

export default defineSettingsPanel({
  get label() {
    return t('computerUse.ui.permissions', 'Permissions');
  },
  get detail() {
    return t('computerUse.ui.whatPoMayDoOnThePaired', 'What Po may do on the paired Mac');
  },
  order: 46,
  component: DesktopPermissionsPanel,
});
