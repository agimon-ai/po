import { defineToolRenderer } from '@agimon-ai/po-core/web';

import { McpToolMessage, mcpToolOutputs } from './_components/McpToolMessage';
import { matchMcpTool, mcpIdentityFromDetails } from './_lib/mcpToolMatch';
export default defineToolRenderer({
  tools: [],
  matches: (toolName, statuses, details) =>
    mcpIdentityFromDetails(details) !== null || matchMcpTool(toolName, statuses) !== null,
  message: McpToolMessage,
  outputs: mcpToolOutputs,
});
