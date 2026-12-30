import { defineActivityGroup } from '@agimon-ai/po-core/native';
import { UsersIcon } from '@agimon-ai/po-native-components';
import { createElement } from 'react';

import { subagentOpenRunAction } from '../_components/SubagentsPanel.native';
import { subagentsTab } from '../_components/SubagentsPanel.native';
import { teamResolver } from '../_lib/openRun';
import { activityRuns, subagents } from '../_lib/subagentsStore.native';
export default defineActivityGroup({
  label: (t) => t('team.activityGroup.label', 'Agents'),
  keys: 'a r',
  icon: () => createElement(UsersIcon),
  statusKey: 'po-team-agents',
  transientTab: subagentsTab,
  resolveTransientTab: teamResolver(subagentOpenRunAction),
  activeSource: {
    subscribe(listener) {
      const subscription = subagents.store.subscribe(listener);
      return () => subscription.unsubscribe();
    },
    isActive(sessionId) {
      return activityRuns(subagents.select(subagents.store.state, sessionId)).length > 0;
    },
  },
});
