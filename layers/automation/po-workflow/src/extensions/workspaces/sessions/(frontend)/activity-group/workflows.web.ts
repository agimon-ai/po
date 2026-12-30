import { defineActivityGroup } from '@agimon-ai/po-core/web';
import { WorkflowIcon } from '@agimon-ai/po-web-components';

import { resolveWorkflowTab } from '../_components/DynamicWorkflowPanel';
import { workflowsTab } from '../_components/WorkflowsPanel';
import { dynamicWorkflows } from '../_lib/dynamicWorkflowStore';
import { isRunningInBackground } from '../_lib/workflowRunPresentation';
import { workflows } from '../_lib/workflowsStore';

/** The group lights up while a YAML run or a dynamic workflow of this session is running. */
const workflowActivitySource = {
  subscribe(listener: () => void) {
    const runs = workflows.store.subscribe(listener);
    const dynamic = dynamicWorkflows.store.subscribe(listener);
    return () => {
      runs.unsubscribe();
      dynamic.unsubscribe();
    };
  },
  isActive(sessionId: string | null) {
    return (
      workflows.select(workflows.store.state, sessionId).runs.some(isRunningInBackground) ||
      (dynamicWorkflows.select(dynamicWorkflows.store.state, sessionId)?.runs.some((run) => run.status === 'running') ??
        false)
    );
  },
};

export default defineActivityGroup({
  name: 'workflows',
  keys: 'w r',
  icon: WorkflowIcon,
  widgetKeys: ['workflow-mcp-progress', 'workflow-mcp-follow'],
  activeSource: workflowActivitySource,
  transientTab: workflowsTab,
  resolveTransientTab: resolveWorkflowTab,
  label: (t) => t('workflow.activityGroup.label', 'Workflows'),
});
