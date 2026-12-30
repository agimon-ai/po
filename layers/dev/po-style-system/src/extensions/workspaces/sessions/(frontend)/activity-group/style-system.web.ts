import { defineActivityGroup } from '@agimon-ai/po-core/web';
import { PaletteIcon } from '@agimon-ai/po-web-components';

import { styleSystemTab } from '../_components/StyleSystemBrowser';

export default defineActivityGroup({
  label: (t) => t('styleSystem.activityGroup.label', 'Style system'),
  name: 'style system',
  keys: '',
  icon: PaletteIcon,
  activeSource: { subscribe: () => () => undefined, isActive: () => false },
  marksBackgroundWork: false,
  transientTab: styleSystemTab,
});
