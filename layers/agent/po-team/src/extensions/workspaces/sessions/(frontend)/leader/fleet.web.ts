import { defineLeaderBinding } from '@agimon-ai/po-core/web';

import { subagentsTab } from '../_components/SubagentsPanel';
import { AGENTS_GROUP } from './_lib/leaderGroups';

/** SPC a r: the runs in this session. The filename is the binding's local name. */
export default defineLeaderBinding({
  path: [
    AGENTS_GROUP,
    {
      key: 'r',
      label: 'runs',
      detail: 'runs in this session',
      translateLabel: (t) => t('team.leader.runs', 'runs'),
      translateDetail: (t) => t('team.leader.runsDetail', 'runs in this session'),
    },
  ],
  run: (context) => context.openTransientTab(subagentsTab()),
});
