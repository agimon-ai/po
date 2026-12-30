import { defineToolRenderer, t } from '@agimon-ai/po-core/native';

import { WorkflowToolMessage } from './_components/WorkflowToolMessage.native';
import { workflowActivity } from './_lib/workflowToolRender';

export default defineToolRenderer({
  tools: [
    'list_workflows',
    'workflow_requirements',
    'launch_workflow',
    'workflow_run',
    'workflow_tools',
    'workflow_delete_definition',
    'scaffold_workflow',
  ],
  message: WorkflowToolMessage,
  activity: (props) => workflowActivity(t, props),
});
