import { defineActivityGroup } from '@agimon-ai/po-core/native';
import { PaletteIcon } from '@agimon-ai/po-native-components';
import { createElement } from 'react';

import { styleSystemTab } from '../_components/StyleSystemBrowser.native';

export default defineActivityGroup({
  label: (t) => t('styleSystem.activityGroup.label', 'Style system'),
  name: 'style system',
  keys: '',
  icon: () => createElement(PaletteIcon),
  activeSource: { subscribe: () => () => undefined, isActive: () => false },
  marksBackgroundWork: false,
  transientTab: styleSystemTab,
});
