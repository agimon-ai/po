import { t, defineDockFace } from '@agimon-ai/po-core/web';
import { WorkflowIcon } from '@agimon-ai/po-web-components';

import { stepPlace } from '../../sessions/(frontend)/_lib/stepPlace';
import { ownsRun } from '../../sessions/(frontend)/_lib/workflowActivity';
import { workflows } from '../../sessions/(frontend)/_lib/workflowsStore';
import { WorkflowDockPanel } from '../../sessions/(frontend)/dock/_components/WorkflowDockPanel';

export default defineDockFace({
  id: 'workflow',
  get label() {
    return t('workflow.ui.workflow', 'Workflow');
  },
  icon: WorkflowIcon,
  order: 20,
  panel: WorkflowDockPanel,
  // Shown in a session that owns a run (a workflow session, or one that ran a workflow itself
  // before), and in a step's own session, which views the run it is a step of.
  visibility: {
    subscribe(listener: () => void) {
      const subscription = workflows.store.subscribe(listener);
      return () => subscription.unsubscribe();
    },
    isVisible(sessionId: string | null) {
      const state = workflows.select(workflows.store.state, sessionId);
      return state.runs.some((run) => ownsRun(run, sessionId)) || stepPlace(state.parentRuns, sessionId) !== undefined;
    },
  },
});
