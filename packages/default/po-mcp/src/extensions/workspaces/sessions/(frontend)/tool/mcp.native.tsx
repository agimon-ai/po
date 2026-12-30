import { defineToolRenderer } from '@agimon-ai/po-core/native';

import { McpToolMessage } from './_components/McpToolMessage.native';
import { matchMcpTool, mcpIdentityFromDetails } from './_lib/mcpToolMatch';

export default defineToolRenderer({
  tools: [],
  matches: (toolName, statuses, details) =>
    mcpIdentityFromDetails(details) !== null || matchMcpTool(toolName, statuses) !== null,
  message: McpToolMessage,
});
