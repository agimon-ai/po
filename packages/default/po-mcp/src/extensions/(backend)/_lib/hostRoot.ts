import { PO_HOST_CONFIG_CONTRACT } from '@agimon-ai/po-config';
import type { PoApi } from '@agimon-ai/po-core/packageApi';
import { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { PO_SERVER_HOST_CONTRACT, PO_SERVER_SCOPE_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { Effect } from 'effect';

import type { McpHostSettings } from '../../../services/mcpHostSettings';
import { createMcpHubApi } from '../../../services/mcpHubApi';
import { hostCapabilities } from './hostCapabilities';
import { createProxyWatch } from './proxyWatch';

export interface McpHostRoot {
  readonly pool?: import('@agimon-ai/po-mcp-proxy').McpHttpPool;
  readonly proxyHost?: import('@agimon-ai/po-mcp-proxy').ProxyHostService;
  /** The hub MCP settings API; absent at session level, where the hub already serves it. */
  readonly hubApi: PoApi | undefined;
  /** Po-wide MCP preferences. Inner levels reuse the host root, so this one instance reaches live sessions. */
  readonly settings: McpHostSettings;
}

/**
 * Builds the hub MCP settings API at the host and workspace levels, reaching the vault through
 * the server scope. The vault is resolved per request rather than injected, so a host without
 * `po/environment-mcp-admin` still mounts the API and answers 503 where a credential is needed.
 */
export const buildMcpHostRoot = Effect.gen(function* () {
  const invocation = yield* PoInvocation;
  const host = yield* PO_SERVER_HOST_CONTRACT;
  const scope = yield* PO_SERVER_SCOPE_CONTRACT;
  const { fs, fileWatch, hostRuntime, settings, vault, path } = yield* hostCapabilities;
  const { createNodeProxyHost } = yield* Effect.promise(() => import('@agimon-ai/po-mcp-proxy/cli'));
  const proxyHost = createNodeProxyHost({ watch: createProxyWatch(fileWatch, path) });
  const pool = yield* Effect.acquireRelease(
    Effect.promise(async () => new (await import('@agimon-ai/po-mcp-proxy')).McpHttpPool(undefined, proxyHost)),
    (owner) => Effect.promise(() => owner.dispose()),
  );
  const root: McpHostRoot = {
    pool,
    proxyHost,
    hubApi:
      host.scope === 'session'
        ? undefined
        : createMcpHubApi({
            pool,
            proxyHost,
            vault,
            settings,
            invocation,
            fs,
            hostRuntime,
            path,
            hostConfig: () => scope.resolve(PO_HOST_CONFIG_CONTRACT),
          }),
    settings,
  };
  return root;
});
