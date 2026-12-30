import { t } from '@agimon-ai/po-core/web';
import { defineSettingsPanel } from '@agimon-ai/po-core/web';
import { SmartphoneIcon } from '@agimon-ai/po-web-components';

import { IosSettingsPanel } from './_components/IosSettingsPanel';

export default defineSettingsPanel({
  label: 'iOS',
  get detail() {
    return t(
      'ios.ui.globalSigningPhoneAvailabilityAndSimulatorPool',
      'Global signing, phone availability and simulator pool settings.',
    );
  },
  order: 65,
  icon: SmartphoneIcon,
  component: IosSettingsPanel,
});
