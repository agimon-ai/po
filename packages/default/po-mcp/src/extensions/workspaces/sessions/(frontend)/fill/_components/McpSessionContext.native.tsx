import { useT } from '@agimon-ai/po-core/native';
import type { WebPluginSlotProps } from '@agimon-ai/po-core/web';
import { useEffect, useState } from 'react';
import { Linking } from 'react-native';

import { mcpSession } from '../../../../../../../generated/client.native';
import {
  MCP_SESSION_APPROVAL_STATUS_KEY,
  MCP_SESSION_AUTH_STATUS_KEY,
  type McpSessionToolDetail,
  parseMcpSessionApprovalStatus,
  parseMcpSessionAuthStatus,
} from '../../../../../../types/webMcp';
import {
  requestMcpSessionAutoApprove,
  requestMcpSessionAuthorization,
  requestMcpSessionDisconnect,
} from '../_lib/mcpSessionCommands';
import { supplySessionSecret } from '../_lib/mcpSessionSecretApi.native';
import { fetchSessionTool } from '../_lib/mcpSessionToolApi.native';
import { useMcpSignIn } from '../_lib/useMcpSignIn';
import { McpServerSheet } from './McpServerSheet.native';
import { type McpSessionServerRow, McpSessionServers } from './McpSessionServers.native';
import { McpToolSchemaSheet } from './McpToolSchemaSheet.native';

interface ToolTarget {
  sessionId: string;
  server: string;
  tool: string;
  piName: string;
  inContext: boolean;
}

/**
 * The session's MCP servers in the phone's Context tab, wired as the web section is: the live
 * status the session publishes, the context inventory for what reached the model, `/mcp auth` and
 * `/mcp disconnect` prompt frames, and the session tool route for a schema.
 */
export function McpSessionContext({
  sessionId,
  statuses,
  sendSessionFrame,
  contextInventory = [],
}: WebPluginSlotProps) {
  const published = parseMcpSessionAuthStatus(statuses[MCP_SESSION_AUTH_STATUS_KEY]) ?? [];
  const [serverTarget, setServerTarget] = useState<{ sessionId: string; name: string } | null>(null);
  const [toolTarget, setToolTarget] = useState<ToolTarget | null>(null);
  const [detail, setDetail] = useState<{ key: string; value?: McpSessionToolDetail; error?: string }>();

  const toolKey = toolTarget ? `${toolTarget.sessionId}:${toolTarget.server}:${toolTarget.tool}` : undefined;
  useEffect(() => {
    if (!toolTarget || !toolKey) return;
    let live = true;
    void fetchSessionTool(toolTarget.sessionId, toolTarget.server, toolTarget.tool).then((result) => {
      if (!live) return;
      setDetail(result.ok ? { key: toolKey, value: result.detail } : { key: toolKey, error: result.error });
    });
    return () => {
      live = false;
    };
  }, [toolKey, toolTarget]);

  const rows: McpSessionServerRow[] = published.map((item) => {
    // Only the context inventory measures what is actually emitted to the model.
    const inventory = contextInventory.filter((entry) => entry.source === 'mcp' && entry.owner === item.name);
    if (inventory.length > 0) {
      return {
        name: item.name,
        state: item.state,
        oauthEligible: item.oauthEligible,
        missingSecrets: item.missingSecrets,
        tools: inventory
          .filter((entry) => entry.itemKind === 'tool')
          .map((entry) => ({ name: entry.name, tokens: entry.tokens ?? undefined, active: entry.active })),
      };
    }
    return {
      name: item.name,
      state: item.state,
      oauthEligible: item.oauthEligible,
      missingSecrets: item.missingSecrets,
      tools: (item.tools ?? []).map((tool) => ({ name: tool.piName ?? tool.name, tokens: tool.tokens, active: false })),
    };
  });

  const selected = serverTarget?.sessionId === sessionId ? serverTarget : null;
  const server = published.find((item) => item.name === selected?.name);

  const oauth = server && (server.oauthEligible || server.state === 'needs-auth' || server.authorizationUrl);
  const account = useMcpSignIn(mcpSession, sessionId, oauth ? server?.name : undefined, server?.state, useT());
  const authorize = (name: string) => {
    if (sessionId === null) return;
    setServerTarget({ sessionId, name });
    const current = published.find((item) => item.name === name);
    if (
      current &&
      !current.oauthEligible &&
      !current.authorizationUrl &&
      current.state !== 'needs-auth' &&
      current.state !== 'connecting'
    ) {
      requestMcpSessionAuthorization(sendSessionFrame, sessionId, name);
    }
  };

  const openTool = (serverName: string, toolName: string) => {
    if (sessionId === null) return;
    const reachable = published.find((item) => item.name === serverName)?.tools ?? [];
    const identity = reachable.find((tool) => (tool.piName ?? tool.name) === toolName);
    if (!identity) return;
    const inContext = contextInventory.some(
      (entry) => entry.source === 'mcp' && entry.name === toolName && entry.active,
    );
    setToolTarget({ sessionId, server: serverName, tool: identity.name, piName: toolName, inContext });
  };

  const shownDetail = detail && detail.key === toolKey ? detail : undefined;

  return (
    <>
      <McpSessionServers
        sessionId={sessionId}
        servers={rows}
        approval={parseMcpSessionApprovalStatus(statuses[MCP_SESSION_APPROVAL_STATUS_KEY])}
        onApprovalChange={
          sessionId === null
            ? undefined
            : (enabled) => requestMcpSessionAutoApprove(sendSessionFrame, sessionId, enabled)
        }
        onAuthorize={authorize}
        onOpenServer={(name) => {
          if (sessionId !== null) setServerTarget({ sessionId, name });
        }}
        onOpenTool={openTool}
      />
      <McpServerSheet
        key={JSON.stringify([sessionId, server?.name])}
        account={oauth ? account : undefined}
        server={
          server
            ? {
                name: server.name,
                state: server.state,
                authorizationUrl: server.authorizationUrl,
                callbackMode: server.callbackMode,
                oauthEligible: server.oauthEligible,
                oauthAuthorized: server.oauthAuthorized,
                missingSecrets: server.missingSecrets,
              }
            : null
        }
        onOpenLink={(url) => void Linking.openURL(url)}
        onReauthorize={() => {
          if (selected) requestMcpSessionAuthorization(sendSessionFrame, selected.sessionId, selected.name);
        }}
        onUnauthorize={async () => {
          if (await account.remove()) setServerTarget((current) => (current === selected ? null : current));
        }}
        onDisconnect={() => {
          if (selected) requestMcpSessionDisconnect(sendSessionFrame, selected.sessionId, selected.name);
        }}
        onSupplySecret={
          selected
            ? (name, value) => supplySessionSecret(selected.sessionId, { server: selected.name, name, value })
            : undefined
        }
        onClose={() => setServerTarget(null)}
      />
      <McpToolSchemaSheet
        target={
          toolTarget ? { piName: toolTarget.piName, server: toolTarget.server, inContext: toolTarget.inContext } : null
        }
        {...(shownDetail?.value ? { detail: shownDetail.value } : {})}
        {...(shownDetail?.error ? { error: shownDetail.error } : {})}
        onClose={() => setToolTarget(null)}
      />
    </>
  );
}
