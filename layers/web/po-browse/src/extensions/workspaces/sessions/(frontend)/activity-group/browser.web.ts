import { defineActivityGroup } from '@agimon-ai/po-core/web';
import { GlobeIcon } from '@agimon-ai/po-web-components';

import { browsersTab } from '../_components/BrowsersPanel';
import { browseActivitySource } from '../_lib/browseActivityStore';

export default defineActivityGroup({
  label: (t) => t('browse.activityGroup.label', 'Browser'),
  keys: 'g b',
  icon: GlobeIcon,
  activeSource: browseActivitySource,
  // A watched or idle browser is state, not background work.
  marksBackgroundWork: false,
  transientTab: browsersTab,
});
