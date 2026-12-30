import { defineLeaderBinding } from '@agimon-ai/po-core/web';

import { runnersTab } from '../_components/RunnersPanel';

/** SPC r l: open the Runners panel in this session. */
export default defineLeaderBinding({
  path: [
    {
      key: 'r',
      label: 'runners',
      detail: 'session shell runners and scripts',
      translateLabel: (t) => t('runner.leader.runners', 'runners'),
      translateDetail: (t) => t('runner.leader.runnersDetail', 'session shell runners and scripts'),
    },
    {
      key: 'l',
      label: 'list',
      detail: 'open runners in this session',
      translateLabel: (t) => t('runner.leader.list', 'list'),
      translateDetail: (t) => t('runner.leader.listDetail', 'open runners in this session'),
    },
  ],
  run: (context) => context.openTransientTab(runnersTab()),
});
