import { defineSettingsPanel } from '@agimon-ai/po-core/web';
import { LockIcon } from '@agimon-ai/po-web-components';

import { VaultSettingsPanel } from './_components/VaultSettingsPanel';

export default defineSettingsPanel({
  label: 'Vault & environments',
  detail: 'Manage saved secrets, environment settings and plugin access.',
  order: 15,
  icon: LockIcon,
  component: VaultSettingsPanel,
});
