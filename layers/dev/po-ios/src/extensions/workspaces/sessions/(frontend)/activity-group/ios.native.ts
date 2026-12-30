import { defineActivityGroup } from '@agimon-ai/po-core/native';
import { SmartphoneIcon } from '@agimon-ai/po-native-components';
import { createElement } from 'react';

import { iosActivityTab } from '../_components/IosActivityPanel.native';
import { iosActivitySource } from '../_lib/iosActivityStore.native';
export default defineActivityGroup({
  keys: 'g i',
  icon: () => createElement(SmartphoneIcon),
  // no-untranslated-jsx: ignore - iOS is Apple's trademark and stays unchanged in every locale.
  label: 'iOS',
  activeSource: iosActivitySource,
  marksBackgroundWork: false,
  transientTab: iosActivityTab,
});
