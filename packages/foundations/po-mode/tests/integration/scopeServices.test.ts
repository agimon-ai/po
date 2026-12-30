import { PO_MCP_STATUS_CONTRACT, type PoMcpStatusService, McpStatusSnapshotSchema } from '@agimon-ai/po-core/mcpStatus';
import { PoServerScope } from '@agimon-ai/po-core/serverPlugin';
import { Check } from 'typebox/value';
import { describe, expect, it, vi } from 'vitest';

import {
  PO_MODE_CATALOG_CONTRACT,
  type ModeActionRequest,
  type ModeActionResponse,
  type ModeCatalogSnapshot,
  type ModeCatalogService,
  createModeCatalogClient,
  registerModeOwner,
} from '../../src/exports';

/** Opens the scope chain down to the level that owns `contract`. */
async function scopeFor(contract: { readonly po: { readonly scope: 'host' | 'workspace' | 'session' } }) {
  const host = await PoServerScope.open('host');
  if (contract.po.scope === 'host') return { scope: host, host };
  const workspace = await PoServerScope.open('workspace', host);
  if (contract.po.scope === 'workspace') return { scope: workspace, host };
  return { scope: await PoServerScope.open('session', workspace), host };
}

const emptySnapshot: ModeCatalogSnapshot = { hostGeneration: 'mode-generation', revision: 0, modes: [] };

function modeService(): ModeCatalogService {
  return {
    generation: 'mode-generation',
    getSnapshot: () => structuredClone(emptySnapshot),
    list: () => [],
    subscribe: vi.fn(() => () => undefined),
    registerOwner: vi.fn(() => ({ getState: vi.fn(), publish: vi.fn(), dispose: vi.fn() })),
    invoke: vi.fn(async (request: ModeActionRequest): Promise<ModeActionResponse> => ({
      operationId: request.operationId,
      catalogRevision: 0,
      mode: {
        descriptor: { source: 'example', id: 'mode', label: 'Mode', description: 'Example', order: 0, actions: [] },
        state: { activation: 'inactive', condition: 'ready', actions: [] },
        ownerGeneration: 'owner',
        registrationId: 'registration',
        stateRevision: 0,
      },
    })),
    dispose: vi.fn(),
  };
}

describe('Server scope service contracts', () => {
  it('publishes and removes MCP status through the service registry', async () => {
    const { scope, host } = await scopeFor(PO_MCP_STATUS_CONTRACT);
    const status: PoMcpStatusService = { generation: 'mcp-1', getSnapshot: () => ({ servers: [] }) };
    const release = await scope.bind(PO_MCP_STATUS_CONTRACT, status);
    expect(scope.resolve(PO_MCP_STATUS_CONTRACT)).toBe(status);
    await release();
    expect(scope.resolve(PO_MCP_STATUS_CONTRACT)).toBeUndefined();
    await host.dispose();
  });

  it('exposes a direct mode client and owner registration over one injected service', async () => {
    const { scope, host } = await scopeFor(PO_MODE_CATALOG_CONTRACT);
    const service = modeService();
    const release = await scope.bind(PO_MODE_CATALOG_CONTRACT, service);
    expect(scope.resolve(PO_MODE_CATALOG_CONTRACT)).toBe(service);
    const client = createModeCatalogClient(service);
    expect(client.getSnapshot()).toEqual(emptySnapshot);
    expect(client.list()).toEqual([]);
    const listener = vi.fn();
    const unsubscribe = client.subscribe(listener);
    expect(service.subscribe).toHaveBeenCalledWith(listener);
    unsubscribe();

    const mode = {
      source: 'example',
      id: 'mode',
      ownerGeneration: 'owner',
      registrationId: 'registration',
    };
    await client.invoke(mode, 'activate');
    expect(service.invoke).toHaveBeenLastCalledWith(
      expect.objectContaining({ mode, actionId: 'activate', arguments: {} }),
      'po/mode-client',
      undefined,
    );
    const signal = new AbortController().signal;
    await client.invoke(mode, 'deactivate', { force: true }, { signal });
    expect(service.invoke).toHaveBeenLastCalledWith(
      expect.objectContaining({ mode, actionId: 'deactivate', arguments: { force: true } }),
      'po/mode-client',
      signal,
    );
    registerModeOwner(service, {
      descriptor: { source: 'example', id: 'mode', label: 'Mode', description: 'Example', order: 0, actions: [] },
      initialState: { activation: 'inactive', condition: 'ready', actions: [] },
      handleAction: vi.fn(),
    });
    expect(service.registerOwner).toHaveBeenCalledOnce();
    await release();
    expect(scope.resolve(PO_MODE_CATALOG_CONTRACT)).toBeUndefined();
    await host.dispose();
  });
});

describe('McpStatusSnapshotSchema', () => {
  it('accepts attributed tools and rejects unknown server states', () => {
    expect(
      Check(McpStatusSnapshotSchema, {
        servers: [{ name: 'pencil', state: 'connected', tools: ['pencil_get_screenshot'], resourceCount: 0 }],
      }),
    ).toBe(true);
    expect(
      Check(McpStatusSnapshotSchema, {
        servers: [{ name: 'pencil', state: 'wedged', tools: [], resourceCount: 0 }],
      }),
    ).toBe(false);
  });
});
