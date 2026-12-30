import { defineActivityGroup } from '@agimon-ai/po-core/web';
import { UsersIcon } from '@agimon-ai/po-web-components';

import { subagentOpenRunAction } from '../_components/AgentThreadPanel';
import { subagentsTab } from '../_components/SubagentsPanel';
import { teamResolver } from '../_lib/openRun';
import { activityRuns, subagents } from '../_lib/subagentsStore';

/**
 * The dock group this package owns. The filename is the group name, which is
 * also the slot other plugins fill: `activity.agents`.
 *
 * It stays visible while the session is idle, because the group is the only
 * way into the fleet and a launcher that appears only once something runs
 * cannot be used to start anything.
 */
export default defineActivityGroup({
  label: (t) => t('team.activityGroup.label', 'Agents'),
  keys: 'a r',
  icon: UsersIcon,
  statusKey: 'po-team-agents',
  activeSource: {
    subscribe(listener: () => void) {
      const subscription = subagents.store.subscribe(listener);
      return () => subscription.unsubscribe();
    },
    isActive(sessionId: string | null) {
      return activityRuns(subagents.select(subagents.store.state, sessionId)).length > 0;
    },
  },
  transientTab: subagentsTab,
  resolveTransientTab: teamResolver(subagentOpenRunAction),
});
