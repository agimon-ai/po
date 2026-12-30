import { PoServerScope, type PoServerHostService } from '@agimon-ai/po-core/serverPlugin';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { PO_ENVIRONMENT_MCP_ADMIN_CONTRACT } from '@agimon-ai/po-vault';
import { Logger, Tracer } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import { serverPlugin as mcpServerPlugin } from '../../../generated/server';
import { McpSettingsManager } from '../../../src/services/mcpSettingsManager';
import { createMcpVault, environmentOwner } from '../../mcpVault';

type MountedApi = Parameters<PoServerHostService['registerApi']>[0];

function hostContext(scope: PoServerHostService['scope']) {
  const registered: MountedApi[] = [];
  const state = { disposed: 0 };
  const host: PoServerHostService = {
    scope,
    context: { scope } as PoServerHostService['context'],
    registerApi(candidate) {
      registered.push(candidate);
      // A scope's host wrapper and the plugin lifecycle both dispose a registration, which is idempotent.
      let live = true;
      return {
        mounted: true,
        dispose: () => {
          if (!live) return;
          live = false;
          state.disposed += 1;
        },
      };
    },
    registerMethod() {
      return { mounted: true, dispose() {} };
    },
    registerChannel() {
      return { mounted: true, dispose: () => undefined };
    },
    mounted: () => registered.map((candidate) => candidate.basePath),
    mountedChannels: () => [],
  };
  return { host, registered, state };
}

describe('mcpServerPlugin', () => {
  it.each(['host', 'workspace'] as const)('mounts the root-built hub API at the %s scope', async (level) => {
    const harness = hostContext(level);
    const scope = await PoServerScope.open(level);
    await scope.serve({ host: harness.host, platform: createNodePlatform() });
    expect(await scope.install([mcpServerPlugin])).toEqual([mcpServerPlugin.name]);
    expect(harness.registered).toEqual([expect.objectContaining({ basePath: 'mcp' })]);
    await scope.dispose();
  });

  it('preserves the masked catalog failure when the borrowed tracer fails', async () => {
    const harness = hostContext('host');
    const scope = await PoServerScope.open('host');
    const vault = createMcpVault();
    await scope.bind(PO_ENVIRONMENT_MCP_ADMIN_CONTRACT, vault, environmentOwner);
    const span = vi.fn(Tracer.nativeTracer.span.bind(Tracer.nativeTracer));
    const flush = vi.fn(async () => undefined);
    await scope.serve({
      host: harness.host,
      platform: {
        ...createNodePlatform(),
        telemetry: {
          tracer: Tracer.make({ span }),
          logger: Logger.make(() => undefined),
          endpointSource: 'none',
          flush,
        },
      },
    });
    await scope.install([mcpServerPlugin]);
    let seen: unknown;
    const read = vi.spyOn(McpSettingsManager.prototype, 'readCatalog').mockImplementation(async function (
      this: McpSettingsManager,
    ) {
      seen = (this as unknown as { vault: () => unknown }).vault();
      throw new Error('private catalog path');
    });
    try {
      const handler = harness.registered[0]!.start({
        scope: 'host',
        onNotice: () => undefined,
        resolveRepository: () => '/repository',
      });
      const call = () => handler.fetch(new Request(`http://po.test/repository?repositoryId=repo-${'a'.repeat(24)}`));
      const response = await call();
      const responseBody = { error: 'The synced MCP catalog could not be read.' };
      expect(response.status).toBe(500);
      expect(await response.json()).toEqual(responseBody);
      await vi.waitFor(() => expect(span).toHaveBeenCalledOnce());
      const recorded = span.mock.results[0]!.value as Tracer.Span;
      expect(recorded.name).toBe('po_mcp.management');
      expect(Object.fromEntries(recorded.attributes)).toEqual({ 'mcp.http_status': 500 });
      span.mockImplementationOnce(() => {
        throw new Error('tracer unavailable');
      });
      const repeated = await call();
      expect(repeated.status).toBe(500);
      expect(await repeated.json()).toEqual(responseBody);
      await vi.waitFor(() => expect(span).toHaveBeenCalledTimes(2));
      expect(read).toHaveBeenCalledTimes(2);
      // The session capability boundary wraps, rather than reexports, the raw provider.
      expect(seen).not.toBe(vault);
      expect((seen as typeof vault).status()).toEqual(vault.status());
      expect((seen as typeof vault).forTarget).toBeTypeOf('function');
      handler.close();
    } finally {
      vi.restoreAllMocks();
      await scope.dispose();
    }
    expect(flush).not.toHaveBeenCalled();
  });

  it('builds the hub API once at host and leaves it to host at workspace', async () => {
    const globalHarness = hostContext('host');
    const workspaceHarness = hostContext('workspace');
    const host = await PoServerScope.open('host');
    await host.serve({ host: globalHarness.host, platform: createNodePlatform() });
    const workspace = await PoServerScope.open('workspace', host);
    await workspace.serve({ host: workspaceHarness.host, platform: createNodePlatform() });
    try {
      await host.install([mcpServerPlugin]);
      await workspace.install([mcpServerPlugin]);
      expect(globalHarness.registered).toEqual([expect.objectContaining({ basePath: 'mcp' })]);
      expect(workspaceHarness.registered).toEqual([]);
    } finally {
      await host.dispose();
    }
  });

  it('unregisters the API when disposed', async () => {
    const harness = hostContext('host');
    const scope = await PoServerScope.open('host');
    await scope.serve({ host: harness.host, platform: createNodePlatform() });
    expect(await scope.install([mcpServerPlugin])).toEqual([mcpServerPlugin.name]);
    await scope.dispose();
    expect(harness.state.disposed).toBe(1);
  });

  it('mounts only the session API at a hub-less session scope', async () => {
    const harness = hostContext('session');
    // Installed directly on a session scope, a tree of one as hub-less hosts open it.
    const scope = await PoServerScope.open('session');
    await scope.serve({ host: harness.host, platform: createNodePlatform() });
    try {
      expect(await scope.install([mcpServerPlugin])).toEqual([mcpServerPlugin.name]);
      expect(harness.registered).toEqual([expect.objectContaining({ basePath: 'mcp-session' })]);
    } finally {
      await scope.dispose();
    }
  });
});
