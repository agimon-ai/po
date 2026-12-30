import { defineActivityGroup } from '@agimon-ai/po-core/web';
import { TaskIcon } from '@agimon-ai/po-web-components';

import { tasks } from '../channel/_lib/tasksStore';
import { tasksTab } from './_lib/tasksTab';

/**
 * The live task board in the session Activity dock.
 *
 * Active means a delegated run is still out, not that the list has entries. A
 * pending task waits for this agent's next turn and reports to nobody, so
 * counting it as running would leave the dock badge, the top bar and the
 * timeline's background-work notice claiming work that nothing will finish.
 */
export default defineActivityGroup({
  label: (t) => t('task.activityGroup.label', 'Tasks'),
  keys: 't l',
  icon: TaskIcon,
  statusKey: '@agimon-ai/po-task',
  marksBackgroundWork: false,
  transientTab: tasksTab,
  restoreTransientTab: tasksTab.restore,
  visibility: {
    subscribe(listener) {
      const subscription = tasks.store.subscribe(listener);
      return () => subscription.unsubscribe();
    },
    isVisible(sessionId) {
      const state = tasks.select(tasks.store.state, sessionId);
      return state.readState !== 'empty' || !!state.refreshError;
    },
  },
  activeSource: {
    subscribe(listener: () => void) {
      const subscription = tasks.store.subscribe(listener);
      return () => subscription.unsubscribe();
    },
    isActive(sessionId: string | null) {
      const state = tasks.select(tasks.store.state, sessionId);
      if (state.summary) return state.summary.runningDelegations > 0;
      return state.tasks.some((task) => task.delegation?.state === 'requested' || task.delegation?.state === 'running');
    },
  },
  // Second only to Approval: the plan is what the person checks most.
  order: 10,
});
