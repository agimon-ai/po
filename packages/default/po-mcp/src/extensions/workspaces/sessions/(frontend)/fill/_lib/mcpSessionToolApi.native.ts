import { t } from '@agimon-ai/po-core/native';

import { mcpSession } from '../../../../../../../generated/client.native';
import {
  MCP_SESSION_TOOL_NAME_QUERY,
  MCP_SESSION_TOOL_SERVER_QUERY,
  type McpSessionToolDetail,
} from '../../../../../../types/webMcp';

export type FetchSessionToolResult = { ok: true; detail: McpSessionToolDetail } | { ok: false; error: string };

/** The phone's half of fetchSessionTool: the same session route over the native sealed transport. */
export async function fetchSessionTool(
  sessionId: string,
  server: string,
  tool: string,
): Promise<FetchSessionToolResult> {
  const result = await mcpSession
    .session(sessionId)
    .sessionTool({ query: { [MCP_SESSION_TOOL_SERVER_QUERY]: server, [MCP_SESSION_TOOL_NAME_QUERY]: tool } });
  if (!result.ok) {
    if (result.status === 0)
      return { ok: false, error: t('mcp.ui.theSessionIsUnreachable', 'The session is unreachable.') };
    return {
      ok: false,
      error:
        result.error === ''
          ? t('mcp.ui.theSessionAnswered', 'The session answered {status}.', { status: result.status })
          : result.error,
    };
  }
  return { ok: true, detail: result.data };
}
