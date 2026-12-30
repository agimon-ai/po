import { describe, expect, it, vi } from 'vitest';

import { type LiveMcpPluginEntry, loadMcpPlugins, mcpUiResource } from '../../src/builders/server/mcpBundleLoader';

const plugin = (name: string) => ({ default: { name, session: { tools: [] } } });

function mcpEntry(packageName: string, overrides: Partial<LiveMcpPluginEntry> = {}): LiveMcpPluginEntry {
  return {
    packageName,
    entry: './src/mcp.ts',
    module: `/pkgs/${packageName}/dist/mcp.mjs`,
    url: `file:///pkgs/${packageName}/dist/mcp.mjs`,
    owners: [{ preset: 'code', layer: 'default' }],
    ...overrides,
  };
}

describe('loadMcpPlugins', () => {
  it('tags each plugin with its canonical reload identity so a reload is distinguishable', async () => {
    const importer = async (url: string) => plugin(url);
    const load = (entry: LiveMcpPluginEntry) =>
      loadMcpPlugins({ entries: [entry], preset: 'code', activeLayers: [], importer });
    const local = await load(mcpEntry('a', { url: 'file:///pkgs/a/dist/mcp.mjs?v=1', contentRevision: null }));
    const reloaded = await load(mcpEntry('a', { url: 'file:///pkgs/a/dist/mcp.mjs?v=2', contentRevision: null }));
    expect(local.plugins[0]!.reloadIdentity).toBe('file:///pkgs/a/dist/mcp.mjs?v=1');
    expect(reloaded.plugins[0]!.reloadIdentity).not.toBe(local.plugins[0]!.reloadIdentity);
    const published = await load(mcpEntry('a', { contentRevision: 'sha256-abc' }));
    expect(published.plugins[0]!.reloadIdentity).toBe('sha256-abc');
    expect(published.plugins[0]!.declaration).not.toHaveProperty('contentRevision');
  });

  it('loads selected plugins and drops unselected ones unless retained', async () => {
    const importer = vi.fn(async (url: string) => plugin(url));
    const entries = [mcpEntry('a'), mcpEntry('b', { owners: [{ preset: 'plan', layer: 'default' }] })];
    const selected = await loadMcpPlugins({ entries, preset: 'code', activeLayers: [], importer });
    expect(selected.plugins.map((item) => item.declaration.packageName)).toEqual(['a']);
    expect(selected.plugins[0]!.declaration).not.toHaveProperty('url');
    const retained = await loadMcpPlugins({
      entries,
      preset: 'code',
      activeLayers: [],
      retainCandidates: true,
      importer,
    });
    expect(retained.plugins.map((item) => item.declaration.packageName)).toEqual(['a', 'b']);
  });

  it('fails closed for a selected plugin and reports a retained unselected failure', async () => {
    const onNotice = vi.fn();
    const importer = async (url: string) => (url.includes('/bad') ? { default: {} } : plugin(url));
    await expect(
      loadMcpPlugins({ entries: [mcpEntry('bad')], preset: 'code', activeLayers: [], importer }),
    ).rejects.toThrow("MCP plugin 'bad' could not load (default export is not an MCP plugin)");
    const loaded = await loadMcpPlugins({
      entries: [mcpEntry('bad', { owners: [{ preset: 'plan', layer: 'default' }] }), mcpEntry('ok')],
      preset: 'code',
      activeLayers: [],
      retainCandidates: true,
      importer,
      onNotice,
    });
    expect(loaded.plugins.map((item) => item.declaration.packageName)).toEqual(['ok']);
    expect(onNotice).toHaveBeenCalledWith("MCP plugin 'bad' could not load (default export is not an MCP plugin)");
  });

  it('serves the composed widget UI with tools whose package owns the widget', async () => {
    const tool = { name: 'card', _meta: { 'po/widget': 'w/card' } };
    const importer = async () => ({ default: { name: 'w', session: { tools: [tool, { name: 'plain' }] } } });
    const uiResource = mcpUiResource('<p>ui</p>', 'a'.repeat(64));
    const loaded = await loadMcpPlugins({
      entries: [mcpEntry('w', { widgets: ['w/card'] })],
      preset: 'code',
      activeLayers: [],
      uiResource,
      importer,
    });
    const session = loaded.plugins[0]!.plugin.session;
    const scope = typeof session === 'function' ? await session({} as never) : session;
    expect(scope.uiResources?.map((resource) => resource.uri)).toEqual([uiResource.uri]);
    expect(scope.tools?.[0]?._meta?.ui?.resourceUri).toBe(uiResource.uri);
    expect(scope.tools?.[1]).toEqual({ name: 'plain' });
  });

  it('shares poisoned URLs with MCP plugins and bounds their session factory', async () => {
    const poisoned = new Set<string>();
    const thrown = await loadMcpPlugins({
      entries: [mcpEntry('bad')],
      preset: 'plan',
      activeLayers: [],
      retainCandidates: true,
      importer: async () => {
        throw new Error('boom');
      },
      poisoned,
    });
    expect(thrown.plugins).toEqual([]);
    expect(poisoned.has(mcpEntry('bad').url)).toBe(true);

    const loaded = await loadMcpPlugins({
      entries: [mcpEntry('slow')],
      preset: 'code',
      activeLayers: [],
      importer: async () => ({
        default: { name: 'slow', session: () => new Promise(() => {}) },
      }),
      factoryTimeoutMs: 20,
      poisoned,
    });
    const session = loaded.plugins[0]!.plugin.session;
    expect(typeof session).toBe('function');
    await expect((session as (context: never) => Promise<unknown>)({} as never)).rejects.toThrow(
      "MCP plugin 'slow' session timed out after 20 ms",
    );
  });
});
