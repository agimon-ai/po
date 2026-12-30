import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';

import { marketplaceSnapshotPath } from '@agimon-ai/po-config/domains';
import type { PoMcpProjectionSource } from '@agimon-ai/po-core/mcpProjection';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import type { TokenStore } from '@agimon-ai/po-mcp-proxy';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createMcpHubApi } from '../src/services/mcpHubApi';
import { McpRuntimeOwner } from '../src/services/mcpRuntime';
import {
  McpSettingsManager,
  type McpSettingsLiveSources,
  resolveWritablePlugin,
  writableTargets,
} from '../src/services/mcpSettingsManager';
import type { McpRepositoryCatalog } from '../src/types/webMcp';
import { hostFs, path } from './hostPath';
import { createMcpVault } from './mcpVault';

const REPOSITORY_ID = `repo-${'a'.repeat(24)}`;
const remote = { type: 'http', url: 'https://mcp.example.test/mcp' };
const temporaryDirectories: string[] = [];

const tokenStore: TokenStore = {
  async read() {
    return undefined;
  },
  async write() {},
  async clear() {},
};

function temporaryDirectory(prefix: string): string {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const directory of temporaryDirectories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

function digest(filePath: string): string {
  return createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

/** One plugin directory holding a native `.mcp.json`, as a live source with its display facts. */
function plugin(directory: string, id: string, name: string, options: { installed?: boolean; config?: unknown } = {}) {
  fs.mkdirSync(directory, { recursive: true });
  const configPath = path.join(directory, '.mcp.json');
  if (options.config !== undefined) fs.writeFileSync(configPath, JSON.stringify(options.config));
  else if (!fs.existsSync(configPath)) fs.writeFileSync(configPath, JSON.stringify({ mcpServers: {} }));
  const sourceId = `plugin:${id.repeat(64)}`;
  return {
    source: { sourceId, owner: 'plugin', format: 'native', configPath, contentDigest: digest(configPath) } as const,
    plugin: { sourceId, name, installed: options.installed ?? false },
  };
}

function liveOf(...plugins: ReturnType<typeof plugin>[]): McpSettingsLiveSources {
  return {
    pluginSources: plugins.map((item): PoMcpProjectionSource => item.source),
    plugins: plugins.map((item) => item.plugin),
    diagnostics: [],
  };
}

describe('plugin write targets', () => {
  it('offers the workspace and each local plugin whose .mcp.json is inside the repository', async () => {
    const root = temporaryDirectory('po-mcp-targets-');
    const design = plugin(path.join(root, 'plugins', 'design'), 'a', 'design');
    const vendored = plugin(path.join(root, 'node_modules', 'vendored'), 'b', 'vendored');

    expect(await writableTargets(root, liveOf(design, vendored), path, hostFs)).toEqual([
      { kind: 'repository' },
      { kind: 'plugin', pluginId: 'a'.repeat(64), pluginName: 'design' },
    ]);
    await expect(resolveWritablePlugin('a'.repeat(64), root, liveOf(design), path, hostFs)).resolves.toMatchObject({
      ok: true,
      path: path.join(root, 'plugins', 'design', '.mcp.json'),
      pluginName: 'design',
    });
  });

  it.each([
    ['under node_modules', (root: string) => path.join(root, 'node_modules', 'pkg'), 'Installed under node_modules.'],
    ["in the repository's .po directory", (root: string) => path.join(root, '.po', 'plugins', 'x'), 'runtime'],
    ['outside the repository', () => path.join(temporaryDirectory('po-mcp-outside-'), 'plugin'), 'Outside'],
  ])('refuses a plugin %s', async (_label, directoryOf, reason) => {
    const root = temporaryDirectory('po-mcp-targets-');
    const live = liveOf(plugin(directoryOf(root), 'c', 'other'));

    const resolved = await resolveWritablePlugin('c'.repeat(64), root, live, path, hostFs);

    expect(resolved).toMatchObject({ ok: false, status: 403 });
    expect(resolved.ok ? '' : resolved.reason).toContain(reason);
  });

  it('reports a missing plugin file without exposing its path', async () => {
    const root = temporaryDirectory('po-mcp-targets-');
    const directory = path.join(root, 'plugins', 'missing');
    const live = liveOf(plugin(directory, 'd', 'missing'));
    fs.rmSync(path.join(directory, '.mcp.json'), { force: true });
    const result = await resolveWritablePlugin('d'.repeat(64), root, live, path, hostFs);
    expect(result).toMatchObject({ ok: false, status: 403, reason: expect.stringContaining('missing path') });
    expect(JSON.stringify(result)).not.toContain(root);
  });

  it('refuses a plugin directory that only looks inside the repository through a symlink', async () => {
    const root = temporaryDirectory('po-mcp-targets-');
    const outside = temporaryDirectory('po-mcp-outside-');
    fs.writeFileSync(path.join(outside, '.mcp.json'), JSON.stringify({ mcpServers: {} }));
    fs.mkdirSync(path.join(root, 'plugins'));
    fs.symlinkSync(outside, path.join(root, 'plugins', 'linked'));

    const resolved = await resolveWritablePlugin(
      'd'.repeat(64),
      root,
      liveOf(plugin(path.join(root, 'plugins', 'linked'), 'd', 'linked')),
      path,
      hostFs,
    );

    expect(resolved).toMatchObject({ ok: false, status: 403, reason: 'Outside this workspace.' });
  });

  it("refuses installed plugins, Po's own directories, and ids the repository's plugins do not name", async () => {
    const root = temporaryDirectory('po-mcp-targets-');
    const installed = plugin(path.join(root, 'plugins', 'installed'), 'e', 'installed', { installed: true });
    const home = plugin(path.join(root, 'po-home', 'plugins', 'fetched'), 'f', 'fetched');
    const live = { ...liveOf(installed, home), runtimeDirectories: [path.join(root, 'po-home')] };

    await expect(resolveWritablePlugin('e'.repeat(64), root, live, path, hostFs)).resolves.toMatchObject({
      ok: false,
      status: 403,
      reason: 'Installed plugin, managed by its package.',
    });
    await expect(resolveWritablePlugin('f'.repeat(64), root, live, path, hostFs)).resolves.toMatchObject({
      ok: false,
      status: 403,
    });
    await expect(resolveWritablePlugin('0'.repeat(64), root, live, path, hostFs)).resolves.toMatchObject({
      ok: false,
      status: 404,
    });
    // A plugin source without its live display facts is not trusted as one of this workspace's plugins.
    await expect(
      resolveWritablePlugin('e'.repeat(64), root, { ...live, plugins: [] }, path, hostFs),
    ).resolves.toMatchObject({
      ok: false,
      status: 404,
    });
  });

  it('labels a plugin winner, and edits and removes it only with the current revision', async () => {
    const root = temporaryDirectory('po-mcp-targets-');
    const design = plugin(path.join(root, 'plugins', 'design'), 'a', 'design', {
      config: { note: 'kept', mcpServers: { figma: remote } },
    });
    const vendored = plugin(path.join(root, 'node_modules', 'vendored'), 'b', 'vendored', {
      config: { mcpServers: { vendored: remote } },
    });
    const live = liveOf(design, vendored);
    const sync = {
      fresh: true,
      reasons: [],
      mcpProjection: {
        version: 1 as const,
        enabled: true,
        fingerprint: 'test',
        repoRoot: root,
        stagingDirectory: path.join(root, '.staging'),
        // The synced digest is stale: settings reads the live copy instead of disabling the layer.
        sources: [{ ...design.source, contentDigest: 'stale' }],
      },
    };
    const manager = new McpSettingsManager({ fs: hostFs, path, tokenStore });
    const repository = { id: REPOSITORY_ID, root, sync, live };

    const catalog = await manager.readCatalog(REPOSITORY_ID, root, sync, live);
    const figma = catalog.servers.find((server) => server.name === 'figma')?.management;
    expect(figma).toMatchObject({
      owner: 'plugin',
      source: { kind: 'plugin', pluginId: 'a'.repeat(64), pluginName: 'design' },
      canRemove: true,
    });
    expect(catalog.servers.find((server) => server.name === 'vendored')?.management).toMatchObject({
      owner: 'read-only',
      source: { kind: 'plugin', pluginName: 'vendored' },
      readOnlyReason: 'Installed under node_modules.',
      canRemove: false,
    });

    const before = fs.readFileSync(design.source.configPath, 'utf8');
    const stale = await manager.mutateServer(
      design.source.configPath,
      'design',
      'figma',
      'f'.repeat(64),
      { pluginId: 'a'.repeat(64) },
      repository,
    );
    expect(stale).toMatchObject({ ok: false, status: 409 });
    // The right revision under another plugin's id is not this plugin's definition.
    expect(
      await manager.mutateServer(
        design.source.configPath,
        'design',
        'figma',
        figma!.revision!,
        { pluginId: 'b'.repeat(64) },
        repository,
      ),
    ).toMatchObject({ ok: false, status: 409 });
    // A plugin owner is never checked without the repository whose plugins name it.
    expect(
      await manager.mutateServer(design.source.configPath, 'design', 'figma', figma!.revision!, {
        pluginId: 'a'.repeat(64),
      }),
    ).toMatchObject({ ok: false, status: 409 });
    expect(fs.readFileSync(design.source.configPath, 'utf8')).toBe(before);

    expect(
      await manager.mutateServer(
        design.source.configPath,
        'design',
        'figma',
        figma!.revision!,
        { pluginId: 'a'.repeat(64) },
        repository,
      ),
    ).toEqual({ ok: true, value: 'none' });
    expect(JSON.parse(fs.readFileSync(design.source.configPath, 'utf8'))).toEqual({ note: 'kept', mcpServers: {} });
    await manager.dispose();
  });
});

describe('plugin targets through the hub API', () => {
  /** A repository whose domain selects one local plugin and one under node_modules, both with a .mcp.json. */
  function workspace(vault?: ReturnType<typeof createMcpVault>) {
    const directory = temporaryDirectory('po-mcp-hub-targets-');
    const root = path.join(directory, 'repository');
    const home = path.join(directory, 'home');
    fs.mkdirSync(home);
    const pluginDirectory = (base: string, name: string) => {
      const directoryPath = path.join(root, base, name);
      fs.mkdirSync(path.join(directoryPath, '.claude-plugin'), { recursive: true });
      fs.writeFileSync(path.join(directoryPath, '.claude-plugin', 'plugin.json'), JSON.stringify({ name }));
      return directoryPath;
    };
    const design = pluginDirectory('plugins', 'design');
    const vendored = pluginDirectory('node_modules', 'vendored');
    fs.writeFileSync(path.join(design, '.mcp.json'), `${JSON.stringify({ note: 1, mcpServers: { figma: remote } })}\n`);
    fs.writeFileSync(path.join(vendored, '.mcp.json'), JSON.stringify({ mcpServers: { vendored: remote } }));
    fs.mkdirSync(path.join(root, '.po'), { recursive: true });
    fs.writeFileSync(
      path.join(root, '.po', 'domains.yaml'),
      'plugins:\n  roots: [plugins, node_modules]\ndomains:\n  default:\n    plugins: [design, vendored]\naliases: {}\n',
    );
    vi.spyOn(McpSettingsManager.prototype, 'dispose').mockResolvedValue();
    const sync = {
      fresh: true,
      reasons: [],
      mcpProjection: {
        version: 1 as const,
        enabled: true,
        fingerprint: 'test',
        repoRoot: root,
        stagingDirectory: path.join(directory, 'staging'),
        sources: [],
      },
    };
    const platform = createNodePlatform().env(directory);
    const read = vi.spyOn(platform, 'readTextFile');
    let url: string | undefined;
    const handler = createMcpHubApi({
      vault: () => vault,
      fs: () => platform,
      path: createNodePlatform().path,
      hostConfig: () => {
        const origin = url;
        return origin
          ? {
              path: '',
              global: async () => '',
              read: async () => ({
                path: '',
                text: undefined,
                settings: { projectTrust: 'ask', marketplace: { url: origin } },
              }),
            }
          : undefined;
      },
    }).start({
      scope: 'workspace',
      onNotice: () => undefined,
      resolveRepository: () => root,
      readRepositorySync: () => sync,
      homeDirectory: home,
      environment: {},
    });
    const send = (method: string, url: string, body?: unknown) =>
      handler.fetch(
        new Request(`http://po.test${url}`, {
          method,
          headers: { 'content-type': 'application/json' },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        }),
      );
    const catalog = async () =>
      (await (await send('GET', `/repository?repositoryId=${REPOSITORY_ID}`)).json()) as McpRepositoryCatalog;
    return {
      root,
      design,
      vendored,
      handler,
      send,
      catalog,
      home,
      read,
      bind: (value?: string) => {
        url = value;
      },
    };
  }

  it('uses the current host marketplace only and never reads Po settings from disk', async () => {
    const { home, read, bind, catalog, handler } = workspace();
    fs.mkdirSync(path.join(home, '.po'), { recursive: true });
    fs.writeFileSync(path.join(home, '.po', 'config.yaml'), 'marketplace: { url: https://disk.test }');
    for (const origin of ['https://first.test', undefined, 'https://second.test']) {
      read.mockClear();
      bind(origin);
      expect((await catalog()).servers.some((server) => server.name === 'figma')).toBe(true);
      const paths = read.mock.calls.map(([file]) => file);
      expect(paths.some((file) => file.endsWith('/config.yaml'))).toBe(false);
      for (const candidate of ['https://first.test', 'https://second.test', 'https://disk.test']) {
        expect(paths.includes(marketplaceSnapshotPath(home, {}, candidate, createNodePlatform().path))).toBe(
          candidate === origin,
        );
      }
    }
    handler.close();
  });

  it('publishes OAuth eligibility for an unchecked plugin server until a static credential wins', async () => {
    const { catalog, root, handler } = workspace(createMcpVault());
    const figma = async () => (await catalog()).servers.find((server) => server.name === 'figma');
    expect(await figma()).toMatchObject({
      pluginOwner: { pluginName: 'design' },
      state: 'not-connected',
      oauthEligible: true,
      credentialPresent: false,
    });
    fs.writeFileSync(
      path.join(root, '.mcp.json'),
      JSON.stringify({
        mcpServers: { figma: { ...remote, headers: { Authorization: 'Bearer token' } } },
      }),
    );
    expect((await figma())?.oauthEligible).not.toBe(true);
    handler.close();
  });

  it('refuses both credential routes if the workspace takes over the plugin server name', async () => {
    const { catalog, root, handler, send } = workspace(createMcpVault());
    const expectedPluginOwner = (await catalog()).servers.find((server) => server.name === 'figma')?.pluginOwner;
    expect(expectedPluginOwner).toBeDefined();
    fs.writeFileSync(path.join(root, '.mcp.json'), JSON.stringify({ mcpServers: { figma: remote } }));
    const replacement = (await catalog()).servers.find((server) => server.name === 'figma');
    expect(replacement?.management?.owner).toBe('repository');
    expect(replacement?.pluginOwner).toBeUndefined();
    const request = { repositoryId: REPOSITORY_ID, serverName: 'figma', expectedPluginOwner };
    expect((await send('POST', '/repository/authorize', request)).status).toBe(409);
    expect(
      (await send('POST', '/repository/secrets', { ...request, name: 'API_KEY', value: 'not-saved' })).status,
    ).toBe(409);
    handler.close();
  });

  it('exposes verified plugin owners even for installed files and checks the current winner before credentials', async () => {
    const vault = createMcpVault();
    const { catalog, handler, design, vendored, send } = workspace(vault);
    const start = vi.spyOn(McpRuntimeOwner.prototype, 'start').mockImplementation(async (options) => {
      options.onServerStateChange?.({ serverName: 'figma', state: 'connected' });
      return undefined;
    });
    const config = JSON.stringify({
      mcpServers: { figma: { ...remote, headers: { Authorization: '${ACCESS_TOKEN}' } } },
    });
    fs.writeFileSync(path.join(design, '.mcp.json'), config);
    const first = (await catalog()).servers.find((server) => server.name === 'figma');
    expect(first?.pluginOwner).toEqual({ pluginId: expect.stringMatching(/^[a-f0-9]{64}$/u), pluginName: 'design' });
    const request = { repositoryId: REPOSITORY_ID, serverName: 'figma', expectedPluginOwner: first?.pluginOwner };
    const key = { name: 'ACCESS_TOKEN', value: 'test-value' };
    fs.rmSync(path.join(design, '.mcp.json'));
    fs.writeFileSync(path.join(vendored, '.mcp.json'), config);
    const second = (await catalog()).servers.find((server) => server.name === 'figma');
    expect(second?.pluginOwner?.pluginName).toBe('vendored');
    expect(second?.pluginOwner?.pluginId).not.toEqual(first?.pluginOwner?.pluginId);
    for (const endpoint of ['/repository/secrets', '/repository/authorize']) {
      const payload = endpoint.endsWith('secrets') ? { ...request, ...key } : request;
      for (const expectedPluginOwner of [null, {}, { pluginId: 'bad', pluginName: 'design' }]) {
        expect((await send('POST', endpoint, { ...payload, expectedPluginOwner })).status).toBe(400);
      }
      for (const expectedPluginOwner of [
        first?.pluginOwner,
        { ...first?.pluginOwner, pluginName: 'vendored' },
        { ...second?.pluginOwner, pluginName: 'design' },
      ]) {
        const refusal = await send('POST', endpoint, { ...payload, expectedPluginOwner });
        expect(refusal.status).toBe(409);
        expect(await refusal.json()).toEqual({
          code: 'MCP_PLUGIN_OWNER_CHANGED',
          error: expect.stringContaining('Nothing was saved'),
        });
      }
    }
    expect(start).not.toHaveBeenCalled();
    expect((await catalog()).servers[0]?.missingSecrets).toEqual(['ACCESS_TOKEN']);
    const current = { ...request, expectedPluginOwner: second?.pluginOwner };
    const saved = await send('POST', '/repository/secrets', { ...current, ...key });
    expect(saved.status).toBe(200);
    expect(await saved.json()).toEqual({ server: 'figma', name: 'ACCESS_TOKEN' });
    expect((await catalog()).servers[0]?.missingSecrets).toEqual([]);
    const authorized = await send('POST', '/repository/authorize', current);
    // Supplying the static header does not make this an OAuth server.
    expect(authorized.status).toBe(404);
    expect(start).not.toHaveBeenCalled();
    fs.writeFileSync(path.join(vendored, '.mcp.json'), JSON.stringify({ mcpServers: { figma: remote } }));
    expect((await send('POST', '/repository/authorize', current)).status).toBe(202);
    await vi.waitFor(() => expect(start).toHaveBeenCalledOnce());
    handler.close();
  });

  it.each(['work', 'default', 'removed', 'renamed'])('binds plugin OAuth to the reviewed target: %s', async (mode) => {
    const vault = createMcpVault();
    const { catalog, handler, design, send } = workspace(vault);
    const expectedPluginOwner = (await catalog()).servers.find((server) => server.name === 'figma')!.pluginOwner!;
    const key = 'plugin:' + expectedPluginOwner.pluginId + '/figma';
    const work = await vault.forTarget('work');
    const environmentId = mode === 'default' ? 'default' : 'work';
    const request = { repositoryId: REPOSITORY_ID, serverName: 'figma', environmentId };
    const entry = (token: string) => ({
      serverUrl: remote.url,
      tokens: { issuer: 'https://issuer.test', token_type: 'Bearer', access_token: token },
    });
    await (await vault.stageLogin(key)).publish(entry('shared'));
    await (await work.stageLogin(key)).publish(entry('override'));
    let release!: () => void;
    const start = vi.spyOn(McpRuntimeOwner.prototype, 'start').mockImplementation(async () => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return undefined;
    });
    try {
      expect((await send('POST', '/repository/authorize', request)).status).toBe(409);
      const response = await send('POST', '/repository/authorize', { ...request, expectedPluginOwner });
      expect(response.status).toBe(202);
      const flow = (await response.json()) as { id: string; environmentId: string };
      expect(flow.environmentId).toBe(environmentId);
      await vi.waitFor(() => expect(start).toHaveBeenCalledOnce());
      const options = start.mock.calls[0]![0];
      const login = await options.tokenStore.beginLogin!('figma', remote.url);
      await login.write('figma', entry('new'));
      if (mode === 'removed') vi.spyOn(vault, 'forTarget').mockRejectedValue(new Error('Environment unavailable.'));
      if (mode === 'renamed')
        fs.writeFileSync(path.join(design, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'other' }));
      if (mode === 'removed' || mode === 'renamed') await expect(login.commit()).rejects.toThrow();
      else await login.commit();
      expect((await vault.resolve(key))?.record.value).toEqual(entry(mode === 'default' ? 'new' : 'shared'));
      expect((await work.resolve(key))?.record.value).toEqual(entry(mode === 'work' ? 'new' : 'override'));
      await send('DELETE', '/repository/authorize/' + flow.id + '?repositoryId=' + REPOSITORY_ID);
    } finally {
      release?.();
      handler.close();
    }
  });

  it('lists the workspace and the local plugin as targets, and labels each server by its file', async () => {
    const { catalog, handler, root } = workspace();

    const read = await catalog();

    expect(read.targets).toEqual([
      { kind: 'repository' },
      { kind: 'plugin', pluginId: expect.stringMatching(/^[a-f0-9]{64}$/u), pluginName: 'design' },
    ]);
    // Plugins are named and identified by digest, never by where they live.
    expect(JSON.stringify(read)).not.toContain(root);
    expect(read.servers.map((server) => [server.name, server.management?.owner, server.management?.source])).toEqual([
      ['figma', 'plugin', { kind: 'plugin', pluginId: expect.any(String), pluginName: 'design' }],
      ['vendored', 'read-only', { kind: 'plugin', pluginId: expect.any(String), pluginName: 'vendored' }],
    ]);
    handler.close();
  });

  it("adds into a writable plugin's .mcp.json by id, and refuses paths, unknown ids and installed plugins", async () => {
    const { catalog, design, vendored, root, send, handler } = workspace();
    const read = await catalog();
    const designId = read.targets!.find((target) => target.kind === 'plugin')!;
    const vendoredId = read.servers.find((server) => server.name === 'vendored')!.management!.source!;
    const add = (target: unknown, name = 'notion', scope = 'repository') =>
      send('POST', '/servers', { scope, repositoryId: REPOSITORY_ID, target, name, entry: remote });

    expect((await add({ kind: 'plugin', pluginId: (designId as { pluginId: string }).pluginId })).status).toBe(201);
    expect(JSON.parse(fs.readFileSync(path.join(design, '.mcp.json'), 'utf8'))).toEqual({
      note: 1,
      mcpServers: { figma: remote, notion: remote },
    });
    expect(fs.existsSync(path.join(root, '.mcp.json'))).toBe(false);

    const untouched = fs.readFileSync(path.join(vendored, '.mcp.json'), 'utf8');
    expect((await add({ kind: 'plugin', pluginId: (vendoredId as { pluginId: string }).pluginId }, 'x')).status).toBe(
      403,
    );
    expect((await add({ kind: 'plugin', pluginId: '0'.repeat(64) }, 'y')).status).toBe(404);
    expect((await add({ kind: 'plugin', pluginId: '../plugins/design' }, 'z')).status).toBe(400);
    expect(
      (await add({ kind: 'plugin', pluginId: 'a'.repeat(64), path: path.join(vendored, '.mcp.json') }, 'z')).status,
    ).toBe(400);
    expect((await add({ kind: 'repository' }, 'w', 'host')).status).toBe(400);
    expect(fs.readFileSync(path.join(vendored, '.mcp.json'), 'utf8')).toBe(untouched);

    expect((await add({ kind: 'repository' }, 'linear')).status).toBe(201);
    expect(JSON.parse(fs.readFileSync(path.join(root, '.mcp.json'), 'utf8'))).toEqual({
      mcpServers: { linear: remote },
    });
    handler.close();
  });

  it('edits and removes a plugin server with its current revision only', async () => {
    const { catalog, design, send, handler } = workspace();
    const figma = (await catalog()).servers.find((server) => server.name === 'figma')!.management!;
    const target = { kind: 'plugin', pluginId: (figma.source as { pluginId: string }).pluginId };
    const before = fs.readFileSync(path.join(design, '.mcp.json'), 'utf8');
    const body = { scope: 'repository', repositoryId: REPOSITORY_ID, target, name: 'figma' };

    const stale = await send('DELETE', '/servers', { ...body, revision: 'f'.repeat(64) });
    expect(stale.status).toBe(409);
    expect((await send('DELETE', '/servers', { ...body, target: undefined, revision: figma.revision })).status).toBe(
      409,
    );
    expect(fs.readFileSync(path.join(design, '.mcp.json'), 'utf8')).toBe(before);

    const edited = await send('PATCH', '/servers', {
      ...body,
      revision: figma.revision,
      entry: { type: 'http', url: remote.url, headers: { Extra: 'value' } },
    });
    expect(edited.status).toBe(200);
    expect(JSON.parse(fs.readFileSync(path.join(design, '.mcp.json'), 'utf8')).mcpServers.figma).toEqual({
      ...remote,
      headers: { Extra: 'value' },
    });
    // The edit changed the revision, so the one read before it no longer removes anything.
    expect((await send('DELETE', '/servers', { ...body, revision: figma.revision })).status).toBe(409);

    const fresh = (await catalog()).servers.find((server) => server.name === 'figma')!.management!;
    const removed = await send('DELETE', '/servers', { ...body, revision: fresh.revision });
    expect(removed.status).toBe(200);
    await expect(removed.json()).resolves.toMatchObject({ liveSessionsChanged: false, syncRequired: true });
    expect(JSON.parse(fs.readFileSync(path.join(design, '.mcp.json'), 'utf8'))).toEqual({ note: 1, mcpServers: {} });
    handler.close();
  });
});
