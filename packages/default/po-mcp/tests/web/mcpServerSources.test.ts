import { renderPlugin } from '@agimon-ai/po-web-dashboard/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { McpRepositorySettingsPanel } from '../../src/extensions/workspaces/(frontend)/repository-settings-panel/_components/McpRepositorySettingsPanel';
import {
  mcpServerSourceSummary,
  mcpTargetFromKey,
  mcpTargetKey,
  mcpTargetLabel,
  mcpTargetOfManagement,
  mcpTargetOptions,
} from '../../src/extensions/workspaces/(frontend)/repository-settings-panel/_lib/mcpServerSources';
import { addMcpServer } from '../../src/extensions/workspaces/(frontend)/repository-settings-panel/_lib/mcpSettingsApi';
import { mcpSettings } from '../../src/extensions/workspaces/(frontend)/repository-settings-panel/_lib/mcpSettingsStore';
import type { McpRepositoryCatalog, McpServerTargetOption } from '../../src/types/webMcp';

const DESIGN_ID = 'a'.repeat(64);
const targets: McpServerTargetOption[] = [
  { kind: 'repository' },
  { kind: 'plugin', pluginId: DESIGN_ID, pluginName: 'design' },
];

afterEach(() => {
  mcpSettings.setState(() => ({
    repositoryId: undefined,
    catalog: undefined,
    authorization: undefined,
    busy: undefined,
    error: undefined,
  }));
});

describe('workspace MCP target picker', () => {
  it('lists the workspace first and then each writable plugin', () => {
    const options = mcpTargetOptions(targets);
    expect(options.map(mcpTargetLabel)).toEqual(['This workspace (.mcp.json)', 'Plugin design (.mcp.json)']);
    expect(options.map(mcpTargetKey)).toEqual(['repository', `plugin:${DESIGN_ID}`]);
    expect(mcpTargetFromKey(options, `plugin:${DESIGN_ID}`)).toEqual(targets[1]);
    expect(mcpTargetFromKey(options, 'plugin:/etc/passwd')).toBeUndefined();
  });

  it('offers the workspace alone when the catalog names no writable plugin', () => {
    expect(mcpTargetOptions(undefined)).toEqual([{ kind: 'repository' }]);
    expect(mcpTargetOptions([{ kind: 'plugin', pluginId: DESIGN_ID, pluginName: 'design' }])).toEqual(targets);
  });

  it('sends a plugin target by id only, through the elevated transport', async () => {
    const requestWithStepUp = vi.fn(async () => Response.json({ scope: 'repository', name: 'figma' }, { status: 201 }));
    const body = {
      scope: 'repository' as const,
      repositoryId: 'repo',
      target: { kind: 'plugin' as const, pluginId: DESIGN_ID },
      name: 'figma',
      entry: { type: 'http' as const, url: 'https://mcp.figma.test/mcp' },
    };
    expect(await addMcpServer(requestWithStepUp, body)).toEqual({ value: { scope: 'repository', name: 'figma' } });
    const [, init] = requestWithStepUp.mock.calls[0] as unknown as [string, RequestInit];
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body as string)).toEqual(body);
  });
});

describe('workspace MCP source labels', () => {
  it('names the file each definition comes from, and why a read-only one cannot change here', () => {
    expect(
      mcpServerSourceSummary({ owner: 'repository', source: { kind: 'repository' }, canEdit: true, canRemove: true }),
    ).toBe('Workspace (.mcp.json).');
    const plugin = {
      owner: 'plugin' as const,
      source: { kind: 'plugin' as const, pluginId: DESIGN_ID, pluginName: 'design' },
      canEdit: true,
      canRemove: true,
      revision: 'b'.repeat(64),
    };
    expect(mcpServerSourceSummary(plugin)).toBe('Plugin design (.mcp.json).');
    expect(mcpTargetOfManagement(plugin)).toEqual({ kind: 'plugin', pluginId: DESIGN_ID });
    expect(
      mcpServerSourceSummary({
        owner: 'read-only',
        source: { kind: 'plugin', pluginId: 'c'.repeat(64), pluginName: 'observability' },
        readOnlyReason: 'Installed plugin, managed by its package.',
        canEdit: false,
        canRemove: false,
      }),
    ).toBe('Plugin observability (.mcp.json), read-only: Installed plugin, managed by its package.');
    expect(
      mcpServerSourceSummary({ owner: 'read-only', source: { kind: 'upstream' }, canEdit: false, canRemove: false }),
    ).toBe('Upstream (mcp-config.yaml), read-only.');
    expect(mcpServerSourceSummary({ owner: 'read-only', canEdit: false, canRemove: false })).toBeUndefined();
    expect(mcpTargetOfManagement({ owner: 'repository', canEdit: true, canRemove: true })).toBeUndefined();
  });

  it('shows the source on every server row of the workspace panel', () => {
    const catalog: McpRepositoryCatalog = {
      repositoryId: 'repo-1',
      sync: { fresh: true, reasons: [] },
      servers: [
        {
          name: 'linear',
          state: 'connected',
          source: 'cached',
          credentialPresent: true,
          tools: [],
          management: { owner: 'repository', source: { kind: 'repository' }, canEdit: true, canRemove: true },
        },
        {
          name: 'figma',
          state: 'not-connected',
          source: 'configured',
          credentialPresent: false,
          tools: [],
          management: {
            owner: 'read-only',
            source: { kind: 'plugin', pluginId: 'c'.repeat(64), pluginName: 'observability' },
            readOnlyReason: 'Installed plugin, managed by its package.',
            canEdit: false,
            canRemove: false,
          },
        },
      ],
      droppedServers: [],
      diagnostics: [],
      targets,
    };
    mcpSettings.setState(() => ({
      repositoryId: 'repo-1',
      catalog,
      authorization: undefined,
      busy: undefined,
      error: undefined,
    }));
    const request = async () => Response.json(catalog);

    const rendered = renderPlugin(McpRepositorySettingsPanel, {
      repository: { id: 'repo-1', name: 'po', path: '/workspace/po', active: true },
      request,
      requestWithStepUp: request,
    });

    expect(rendered.error).toBeUndefined();
    expect(rendered.includes('Workspace (.mcp.json).')).toBe(true);
    expect(
      rendered.includes('Plugin observability (.mcp.json), read-only: Installed plugin, managed by its package.'),
    ).toBe(true);
  });
});

describe('repository settings status feedback', () => {
  const repository = { id: 'repo', name: 'Workspace', path: '/workspace', active: true };
  const request = async () => Response.json({});
  it('asks for a repository before showing a catalog', () => {
    const view = renderPlugin(McpRepositorySettingsPanel, {
      repository: null,
      request,
      requestWithStepUp: request,
    });
    expect(view.error).toBeUndefined();
    expect(view.includes('No repository picked')).toBe(true);
  });
  it.each(['loading', 'discovering', undefined] as const)('shows the empty catalog while %s', (busy) => {
    mcpSettings.setState(() => ({
      repositoryId: 'repo',
      catalog: undefined,
      authorization: undefined,
      busy,
      error: 'Hub unavailable.',
    }));
    const view = renderPlugin(McpRepositorySettingsPanel, { repository, request, requestWithStepUp: request });
    expect(view.error).toBeUndefined();
    expect(view.includes(busy === 'loading' ? 'Reading the catalog' : 'No servers yet')).toBe(true);
    expect(view.includes('Hub unavailable.')).toBe(true);
  });
  it.each(['waiting', 'completed', 'failed', 'cancelled', 'expired', 'starting'] as const)(
    'explains %s sign-in beside stale sync diagnostics',
    (status) => {
      mcpSettings.setState(() => ({
        repositoryId: 'repo',
        busy: status === 'waiting' ? 'cancelling' : undefined,
        error: undefined,
        authorization: {
          id: 'flow',
          repositoryId: 'repo',
          serverName: 'example',
          status,
          expiresAt: 123,
          ...(status === 'waiting' ? { authorizationUrl: 'https://login.test/' } : {}),
          ...(status === 'failed' ? { error: 'The server refused sign-in.' } : {}),
        },
        catalog: {
          repositoryId: 'repo',
          sync: { fresh: false, reasons: status === 'starting' ? [] : ['configuration-changed', 'custom reason'] },
          servers: [
            {
              name: 'example',
              state: 'failed',
              source: 'cached',
              credentialPresent: true,
              error: 'Connection unavailable.',
              tools: [{ name: 'search', piName: 'example_search' }],
            },
          ],
          droppedServers: ['blocked'],
          diagnostics: ['Configuration needs attention.'],
        },
      }));
      const view = renderPlugin(McpRepositorySettingsPanel, { repository, request, requestWithStepUp: request });
      expect(view.error).toBeUndefined();
      expect(view.includes('Run po sync, then refresh.')).toBe(true);
      expect(view.includes('Credential saved.')).toBe(true);
      expect(view.includes('1 tool, cached')).toBe(true);
      expect(view.includes('Connection unavailable.')).toBe(true);
      expect(view.includes('Left out by policy: blocked.')).toBe(true);
      expect(view.includes('Configuration needs attention.')).toBe(true);
      expect(view.includes('Open sign-in page')).toBe(status === 'waiting');
      if (status === 'failed') expect(view.includes('The server refused sign-in.')).toBe(true);
    },
  );
});
