import { defineToolRenderer, t } from '@agimon-ai/po-core/web';

import { WorkflowToolMessage } from './_components/WorkflowToolMessage';
import { workflowActivity } from './_lib/workflowToolRender';

// The workflow tools' timeline cards, the web half of src/tui/workflow/workflowToolRender.ts.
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
