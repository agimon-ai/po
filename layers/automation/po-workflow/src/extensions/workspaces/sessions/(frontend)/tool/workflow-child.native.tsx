import { defineToolRenderer } from '@agimon-ai/po-core/native';

import { WorkflowChildToolMessage } from './_components/WorkflowChildToolMessage.native';
import { matchesWorkflowChildTool, WORKFLOW_CHILD_TOOL_NAMES } from './_lib/workflowChildToolView';

/** The runtime registers only the child tools a session's role allows, so the names are matched, not just listed. */
export default defineToolRenderer({
  tools: [...WORKFLOW_CHILD_TOOL_NAMES],
  matches: matchesWorkflowChildTool,
  message: WorkflowChildToolMessage,
});
