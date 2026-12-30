import { defineActivityGroup } from '@agimon-ai/po-core/web';
import { SmartphoneIcon } from '@agimon-ai/po-web-components';

import { iosActivityTab } from '../_components/IosActivityPanel';
import { iosActivitySource } from '../_lib/iosActivityStore';
export default defineActivityGroup({
  keys: 'g i',
  icon: SmartphoneIcon,
  // no-untranslated-jsx: ignore - iOS is Apple's trademark and stays unchanged in every locale.
  label: 'iOS',
  activeSource: iosActivitySource,
  marksBackgroundWork: false,
  transientTab: iosActivityTab,
});
