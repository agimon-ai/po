import { t } from '@agimon-ai/po-core/native';
import { defineSettingsPanel } from '@agimon-ai/po-core/native';

import { IosSettingsPanel } from './_components/IosSettingsPanel.native';

export default defineSettingsPanel({
  label: 'iOS',
  get detail() {
    return t(
      'ios.ui.globalSigningPhoneAvailabilityAndSimulatorPool',
      'Global signing, phone availability and simulator pool settings.',
    );
  },
  order: 65,
  component: IosSettingsPanel,
});
