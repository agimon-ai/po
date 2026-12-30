import { defineActivityGroup } from '@agimon-ai/po-core/web';
import { PlayCircleIcon } from '@agimon-ai/po-web-components';

import { runnersTab } from '../_components/RunnersPanel';
import { runnerActivitySource } from '../_lib/runnersStore';
export default defineActivityGroup({
  label: (t) => t('runner.activityGroup.label', 'Runners'),
  keys: 'r l',
  icon: PlayCircleIcon,
  activeSource: runnerActivitySource,
  transientTab: runnersTab,
});
