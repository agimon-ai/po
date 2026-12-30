import type { PoMcpRemoteServer, PoMcpRemoteServersService } from '../../workerBindings';
import { mcpBlockedHosts } from './cloudRouting';
import type { PoWorkerEnv } from './poSessionObject';

/**
 * The remote MCP seam for one signed-in session, or undefined while `PO_CLOUD_MCP` is not `on`.
 * Without it po-mcp registers no MCP tools. Servers are read once per session from the org object.
 */
export function cloudRemoteMcpServers(
  env: Pick<PoWorkerEnv, 'PO_CLOUD_MCP' | 'PO_IDENTITY_ISSUER' | 'PO_NETWORKS'>,
  tenant: { org: string; workspaceId: string } | undefined,
  sessionId: string,
): PoMcpRemoteServersService | undefined {
  if (env.PO_CLOUD_MCP !== 'on' || !tenant) return undefined;
  return {
    blockedHosts: mcpBlockedHosts(env),
    load: async () =>
      (await env.PO_NETWORKS.get(env.PO_NETWORKS.idFromName(tenant.org)).sessionMcpServers(
        tenant.org,
        tenant.workspaceId,
        sessionId,
      )) as PoMcpRemoteServer[],
  };
}
