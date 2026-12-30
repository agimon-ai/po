import type { PoApi } from '@agimon-ai/po-core/packageApi';

import type { McpSessionAuthState, McpSessionServerList } from '../../types/webMcp';
import type { RemoteMcpConnection } from '../remoteMcp';

const JSON_HEADERS = { 'content-type': 'application/json' };

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: JSON_HEADERS });
}

export interface EdgeMcpSessionInventoryInput {
  readonly disposed: boolean;
  readonly pendingSelection?: boolean;
  readonly connection?: Pick<RemoteMcpConnection, 'connectedServers' | 'failures'>;
}

/**
 * Pure in-memory server inventory for the edge session root.
 * Includes connected zero-tool servers and failed servers without opening connections or exposing secrets.
 */
export function buildEdgeMcpSessionServerList(input: EdgeMcpSessionInventoryInput): McpSessionServerList | undefined {
  if (input.disposed || input.pendingSelection) return undefined;
  const { connection } = input;
  if (!connection) return { servers: [] };
  const servers: Array<{ name: string; state: McpSessionAuthState }> = [];
  const seen = new Set<string>();
  for (const name of connection.connectedServers) {
    if (seen.has(name)) continue;
    seen.add(name);
    servers.push({ name, state: 'connected' });
  }
  for (const failure of connection.failures) {
    if (seen.has(failure.name)) continue;
    seen.add(failure.name);
    servers.push({ name: failure.name, state: 'failed' });
  }
  return { servers };
}

/**
 * Edge-safe `mcp-session` API serving only `GET /servers` from live in-memory state.
 * No Node imports, no connection pool, no secret resolution, no tool schema discovery.
 */
export function createEdgeMcpSessionApi(list: () => McpSessionServerList | undefined): PoApi {
  return {
    basePath: 'mcp-session',
    start() {
      return {
        async fetch(request) {
          const url = new URL(request.url);
          if (request.method === 'GET' && url.pathname === '/servers') {
            const snapshot = list();
            if (!snapshot) return json({ error: 'Session unavailable.' }, 503);
            const servers = snapshot.servers.map(({ name, state }) => ({ name, state }));
            return Response.json({ servers }, { headers: { 'cache-control': 'no-store' } });
          }
          return json({ error: 'Not found.' }, 404);
        },
        close: () => undefined,
      };
    },
  };
}
