import { defineSettingsPanel } from '@agimon-ai/po-core/native';

import { VaultSettingsPanel } from './_components/VaultSettingsPanel.native';

export default defineSettingsPanel({
  label: 'Vault & environments',
  detail: 'Manage saved secrets, environment settings and plugin access.',
  order: 15,
  component: VaultSettingsPanel,
});
