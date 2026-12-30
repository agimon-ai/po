import { defineActivityGroup } from '@agimon-ai/po-core/native';
import { WorkflowIcon } from '@agimon-ai/po-native-components';
import { createElement } from 'react';

import { resolveWorkflowTab } from '../_components/DynamicWorkflowPanel.native';
import { workflowsTab } from '../_components/WorkflowPanel.native';
import { dynamicWorkflows } from '../_lib/dynamicWorkflowStore.native';
import { isRunningInBackground } from '../_lib/workflowRunPresentation';
import { workflows } from '../_lib/workflowsStore.native';
export default defineActivityGroup({
  label: (t) => t('workflow.activityGroup.label', 'Workflows'),
  keys: 'w r',
  icon: () => createElement(WorkflowIcon),
  widgetKeys: ['workflow-mcp-progress', 'workflow-mcp-follow'],
  transientTab: workflowsTab,
  resolveTransientTab: resolveWorkflowTab,
  // Lit while a YAML run or a dynamic workflow of this session is running.
  activeSource: {
    subscribe(listener) {
      const runs = workflows.store.subscribe(listener);
      const dynamic = dynamicWorkflows.store.subscribe(listener);
      return () => {
        runs.unsubscribe();
        dynamic.unsubscribe();
      };
    },
    isActive(sessionId) {
      return (
        workflows.select(workflows.store.state, sessionId).runs.some(isRunningInBackground) ||
        (dynamicWorkflows
          .select(dynamicWorkflows.store.state, sessionId)
          ?.runs.some((run) => run.status === 'running') ??
          false)
      );
    },
  },
});
