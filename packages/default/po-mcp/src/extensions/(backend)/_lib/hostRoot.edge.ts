// Edge build of the host root: same names as root.server.ts. Settings and the personal server list live in
// files on the host's own `po/fs`, so the hub API serves them as the Node hub does. A repository checkout and
// local processes are what the edge lacks, so that API answers those routes 501 rather than an empty catalog.
import type { PoApi } from '@agimon-ai/po-core/packageApi';
import { PO_SERVER_HOST_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { Effect } from 'effect';

import { createMcpHostHubApi } from '../../../services/mcpHostHubApi';
import type { McpHostSettings } from '../../../services/mcpHostSettings';
import { hostCapabilities } from './hostCapabilities';

export interface McpHostRoot {
  readonly pool?: import('@agimon-ai/po-mcp-proxy').McpHttpPool;
  readonly proxyHost?: import('@agimon-ai/po-mcp-proxy').ProxyHostService;
  /** The hub MCP settings API; absent at session level, where the hub already serves it. */
  readonly hubApi: PoApi | undefined;
  /** Po-wide MCP preferences, read from the host's settings file. Destructive tools ask until it has been read. */
  readonly settings: McpHostSettings;
}

/**
 * Builds the hub MCP settings API at the host and workspace levels, reaching the vault through
 * the server scope. The vault is resolved per request rather than injected, so a host without
 * `po/environment-mcp-admin` still mounts the API and answers 503 where a credential is needed.
 */
export const buildMcpHostRoot = Effect.gen(function* () {
  const host = yield* PO_SERVER_HOST_CONTRACT;
  const { settings, vault, fs, path } = yield* hostCapabilities;
  const root: McpHostRoot = {
    hubApi:
      host.scope === 'session'
        ? undefined
        : createMcpHostHubApi({
            fs,
            path,
            vault,
            settings,
          }),
    settings,
  };
  return root;
});
