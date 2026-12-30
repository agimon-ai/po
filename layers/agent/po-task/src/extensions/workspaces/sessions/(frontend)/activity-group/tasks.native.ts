import { defineActivityGroup } from '@agimon-ai/po-core/native';
import { TaskIcon } from '@agimon-ai/po-native-components';
import { createElement } from 'react';

import { tasks } from '../channel/_lib/tasksStore.native';
import { tasksTab } from './_lib/tasksTab.native';

/**
 * The live task board in the app's Activity list, matching tasks.web.ts.
 *
 * Active means a delegated run is still out, not that the list has entries: a
 * pending task waits for this agent's next turn and reports to nobody.
 */
export default defineActivityGroup({
  label: (t) => t('task.activityGroup.label', 'Tasks'),
  keys: 't l',
  // The shared activity contract still supplies web-only icon props.
  icon: (_props: { 'aria-hidden'?: boolean; className?: string }) => createElement(TaskIcon),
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
