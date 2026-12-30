import { defineActivityGroup } from '@agimon-ai/po-core/native';
import { GlobeIcon } from '@agimon-ai/po-native-components';
import { createElement } from 'react';

import { browsersTab } from '../_components/BrowsersPanel.native';
import { browseActivitySource } from '../_lib/browseActivityStore.native';

export default defineActivityGroup({
  label: (t) => t('browse.activityGroup.label', 'Browser'),
  keys: 'g b',
  icon: () => createElement(GlobeIcon),
  activeSource: browseActivitySource,
  // A watched or idle browser is state, not background work.
  marksBackgroundWork: false,
  transientTab: browsersTab,
});
