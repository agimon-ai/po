import { t, defineDockFace } from '@agimon-ai/po-core/native';

import { stepPlace } from '../../sessions/(frontend)/_lib/stepPlace';
import { ownsRun } from '../../sessions/(frontend)/_lib/workflowActivity';
import { workflows } from '../../sessions/(frontend)/_lib/workflowsStore.native';
import { WorkflowDockPanel } from '../../sessions/(frontend)/dock/_components/WorkflowDockPanel.native';

export default defineDockFace({
  id: 'workflow',
  get label() {
    return t('workflow.ui.workflow', 'Workflow');
  },
  order: 20,
  ownsScroll: true,
  panel: WorkflowDockPanel,
  visibility: {
    subscribe(listener: () => void) {
      const subscription = workflows.store.subscribe(listener);
      return () => subscription.unsubscribe();
    },
    // As on the web: a session that owns a run, or a step's own session viewing the run it belongs to.
    isVisible(sessionId: string | null) {
      const state = workflows.select(workflows.store.state, sessionId);
      return state.runs.some((run) => ownsRun(run, sessionId)) || stepPlace(state.parentRuns, sessionId) !== undefined;
    },
  },
});
