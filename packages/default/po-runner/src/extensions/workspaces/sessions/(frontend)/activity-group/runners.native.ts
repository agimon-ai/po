import { defineActivityGroup } from '@agimon-ai/po-core/native';
import { PlayCircleIcon } from '@agimon-ai/po-native-components';
import { createElement } from 'react';

import { runnersTab } from '../_components/RunnersPanel.native';
import { runnerActivitySource } from '../_lib/runnersStore.native';

export default defineActivityGroup({
  label: (t) => t('runner.activityGroup.label', 'Runners'),
  name: 'runners',
  keys: 'r l',
  icon: () => createElement(PlayCircleIcon),
  activeSource: runnerActivitySource,
  transientTab: runnersTab,
});
