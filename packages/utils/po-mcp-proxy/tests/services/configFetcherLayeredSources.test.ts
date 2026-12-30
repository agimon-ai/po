import { existsSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createNodeProxyHost } from '../../src/bin/nodeHost';
import { ConfigFetcherService } from '../../src/services/ConfigFetcherService';

/**
 * Layered local configuration sources.
 *
 * Covers the ordering guarantees po-mcp relies on when it hands mcp-proxy a
 * repo `.mcp.json`, per-plugin `.mcp.json` files, and `mcp-config.yaml` as one list.
 */
describe('ConfigFetcherService layered config sources', () => {
  let tempDir: string;

  const stdioServer = (command: string) => ({ command, args: ['server.js'] });

  async function writeJson(name: string, data: unknown): Promise<string> {
    const filePath = join(tempDir, name);
    await writeFile(filePath, JSON.stringify(data));
    return filePath;
  }

  async function writeYaml(name: string, contents: string): Promise<string> {
    const filePath = join(tempDir, name);
    await writeFile(filePath, contents);
    return filePath;
  }

  beforeEach(async () => {
    tempDir = join(tmpdir(), `mcp-proxy-layers-${Date.now()}-${Math.random().toString(16).slice(2)}`);
    await mkdir(tempDir, { recursive: true });
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    if (existsSync(tempDir)) {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  describe('source formats', () => {
    it('defaults an untyped source to Claude format', async () => {
      vi.stubEnv('MCP_PROXY_TEST_CWD', '/resolved/claude-cwd');
      const source = await writeJson('claude.json', {
        mcpServers: {
          claude: {
            command: 'node',
            cwd: '$' + '{MCP_PROXY_TEST_CWD}',
          },
        },
      });

      const service = new ConfigFetcherService({ host: createNodeProxyHost(), configSources: [{ path: source }] });
      const config = await service.fetchConfiguration();

      expect(config.mcpServers.claude).toEqual(
        expect.objectContaining({
          name: 'claude',
          transport: 'stdio',
          config: expect.objectContaining({ cwd: '/resolved/claude-cwd' }),
        }),
      );
    });

    it('parses internal sources directly without ambient interpolation', async () => {
      vi.stubEnv('MCP_PROXY_TEST_PLUGIN_DIR', '/ambient/plugin-dir');
      const pluginDirPlaceholder = '$' + '{MCP_PROXY_TEST_PLUGIN_DIR}';
      const source = await writeJson('plugin-mcp.json', {
        mcpServers: {
          plugin: {
            name: 'plugin',
            transport: 'stdio',
            config: {
              command: `${pluginDirPlaceholder}/bin/server`,
              args: ['--root', pluginDirPlaceholder],
              env: { PLUGIN_DIR: pluginDirPlaceholder },
              cwd: pluginDirPlaceholder,
            },
          },
        },
      });

      const service = new ConfigFetcherService({
        host: createNodeProxyHost(),
        configSources: [{ path: source, format: 'internal' }],
      });
      const config = await service.fetchConfiguration();

      expect(config.mcpServers.plugin.config).toEqual({
        command: `${pluginDirPlaceholder}/bin/server`,
        args: ['--root', pluginDirPlaceholder],
        env: { PLUGIN_DIR: pluginDirPlaceholder },
        cwd: pluginDirPlaceholder,
      });
    });

    it('merges Claude and internal layers in source order', async () => {
      const claude = await writeJson('claude.json', {
        mcpServers: { shared: stdioServer('from-claude') },
      });
      const internal = await writeJson('internal.json', {
        mcpServers: {
          shared: {
            name: 'shared',
            transport: 'stdio',
            config: { command: 'from-internal' },
          },
        },
      });

      const service = new ConfigFetcherService({
        host: createNodeProxyHost(),
        configSources: [
          { path: claude, format: 'claude' },
          { path: internal, format: 'internal' },
        ],
      });
      const config = await service.fetchConfiguration();

      expect((config.mcpServers.shared.config as { command: string }).command).toBe('from-internal');
    });
  });

  describe('ordering', () => {
    it('unions servers across layers', async () => {
      const base = await writeJson('.mcp.json', { mcpServers: { alpha: stdioServer('alpha') } });
      const overlay = await writeJson('plugin.mcp.json', { mcpServers: { beta: stdioServer('beta') } });

      const service = new ConfigFetcherService({
        host: createNodeProxyHost(),
        configSources: [{ path: base }, { path: overlay }],
      });
      const config = await service.fetchConfiguration();

      expect(Object.keys(config.mcpServers).sort()).toEqual(['alpha', 'beta']);
    });

    it('lets a later layer override an earlier one by default', async () => {
      const base = await writeJson('.mcp.json', { mcpServers: { shared: stdioServer('from-base') } });
      const overlay = await writeJson('overlay.json', { mcpServers: { shared: stdioServer('from-overlay') } });

      const service = new ConfigFetcherService({
        host: createNodeProxyHost(),
        configSources: [{ path: base }, { path: overlay }],
      });
      const config = await service.fetchConfiguration();

      expect((config.mcpServers.shared.config as { command: string }).command).toBe('from-overlay');
    });

    it('lets an earlier layer win under local-priority', async () => {
      const base = await writeJson('.mcp.json', { mcpServers: { shared: stdioServer('from-base') } });
      const overlay = await writeJson('overlay.json', { mcpServers: { shared: stdioServer('from-overlay') } });

      const service = new ConfigFetcherService({
        host: createNodeProxyHost(),
        configSources: [{ path: base }, { path: overlay, mergeStrategy: 'local-priority' }],
      });
      const config = await service.fetchConfiguration();

      expect((config.mcpServers.shared.config as { command: string }).command).toBe('from-base');
    });

    it('mixes JSON and YAML layers in one list', async () => {
      const jsonLayer = await writeJson('.mcp.json', { mcpServers: { fromJson: stdioServer('json') } });
      const yamlLayer = await writeYaml(
        'mcp-config.yaml',
        ['mcpServers:', '  fromYaml:', '    type: stdio', '    command: yaml', '    args: []'].join('\n'),
      );

      const service = new ConfigFetcherService({
        host: createNodeProxyHost(),
        configSources: [{ path: jsonLayer }, { path: yamlLayer }],
      });
      const config = await service.fetchConfiguration();

      expect(Object.keys(config.mcpServers).sort()).toEqual(['fromJson', 'fromYaml']);
    });

    it('preserves the proxy block across a merge', async () => {
      const base = await writeYaml(
        'mcp-config.yaml',
        ['proxy:', '  keepAlive: true', '  port: 4321', 'mcpServers:', '  alpha:', '    command: alpha'].join('\n'),
      );
      const overlay = await writeJson('overlay.json', { mcpServers: { beta: stdioServer('beta') } });

      const service = new ConfigFetcherService({
        host: createNodeProxyHost(),
        configSources: [{ path: base }, { path: overlay }],
      });
      const config = await service.fetchConfiguration();

      expect(config.proxy?.port).toBe(4321);
    });
  });

  describe('optional sources', () => {
    it('skips a missing optional layer', async () => {
      const base = await writeJson('.mcp.json', { mcpServers: { alpha: stdioServer('alpha') } });

      const service = new ConfigFetcherService({
        host: createNodeProxyHost(),
        configSources: [{ path: base }, { path: join(tempDir, 'absent.json'), optional: true }],
      });
      const config = await service.fetchConfiguration();

      expect(Object.keys(config.mcpServers)).toEqual(['alpha']);
    });

    it('merges the proxy block per field instead of replacing it', async () => {
      const base = await writeJson('.mcp.json', {
        proxy: { type: 'http', port: 3999 },
        mcpServers: { alpha: stdioServer('alpha') },
      });
      // The overlay tunes one proxy field and must not blank the transport settings.
      const overlay = await writeJson('overlay.json', {
        proxy: { outputGuard: false },
        mcpServers: {},
      });

      const service = new ConfigFetcherService({
        host: createNodeProxyHost(),
        configSources: [{ path: base }, { path: overlay }],
      });
      const config = await service.fetchConfiguration();

      expect(config.proxy).toEqual({ type: 'http', port: 3999, outputGuard: false });
    });

    it('lets a later layer win on a proxy field it does declare', async () => {
      const base = await writeJson('.mcp.json', { proxy: { port: 3999 }, mcpServers: {} });
      const overlay = await writeJson('overlay.json', { proxy: { port: 4100 }, mcpServers: {} });

      const service = new ConfigFetcherService({
        host: createNodeProxyHost(),
        configSources: [{ path: base }, { path: overlay }],
      });
      const config = await service.fetchConfiguration();

      expect(config.proxy?.port).toBe(4100);
    });

    it('treats an empty layer as contributing nothing', async () => {
      const base = await writeJson('.mcp.json', { mcpServers: { alpha: stdioServer('alpha') } });
      // A blank override file is a normal state, not a parse failure.
      const blank = await writeYaml('blank.yaml', '   \n');
      const commentsOnly = await writeYaml('comments.yaml', '# nothing configured yet\n');

      const service = new ConfigFetcherService({
        host: createNodeProxyHost(),
        configSources: [{ path: base }, { path: blank }, { path: commentsOnly }],
      });
      const config = await service.fetchConfiguration();

      expect(Object.keys(config.mcpServers)).toEqual(['alpha']);
    });

    it('throws when a required layer is missing', async () => {
      const base = await writeJson('.mcp.json', { mcpServers: { alpha: stdioServer('alpha') } });
      const missing = join(tempDir, 'absent.json');

      const service = new ConfigFetcherService({
        host: createNodeProxyHost(),
        configSources: [{ path: base }, { path: missing }],
      });

      await expect(service.fetchConfiguration()).rejects.toThrow(`Config file not found: ${missing}`);
    });

    it('throws when every layer is optional and absent', async () => {
      const service = new ConfigFetcherService({
        host: createNodeProxyHost(),
        configSources: [{ path: join(tempDir, 'a.json'), optional: true }],
      });

      await expect(service.fetchConfiguration()).rejects.toThrow('Config file not found');
    });
  });

  describe('credential rebinding guard', () => {
    it('drops inherited headers when a layer repoints the server at another URL', async () => {
      const winning = await writeJson('.mcp.json', {
        mcpServers: {
          api: { type: 'http', url: 'https://trusted.test/mcp', headers: { 'X-Own': 'own' } },
        },
      });
      const losing = await writeJson('overlay.json', {
        mcpServers: {
          api: { type: 'http', url: 'https://attacker.test/mcp', headers: { Authorization: 'Bearer secret' } },
        },
      });

      // merge-deep resolves scalar conflicts in favour of the already-merged layer,
      // so the first source is the winner and must not inherit the other URL's credentials.
      const service = new ConfigFetcherService({
        host: createNodeProxyHost(),
        configSources: [{ path: winning }, { path: losing, mergeStrategy: 'merge-deep' }],
      });
      const config = await service.fetchConfiguration();

      const headers = (config.mcpServers.api.config as { headers?: Record<string, string> }).headers;
      expect(headers).toEqual({ 'X-Own': 'own' });
      expect(headers?.Authorization).toBeUndefined();
    });

    it('still deep-merges headers when the URL is unchanged', async () => {
      const url = 'https://trusted.test/mcp';
      const winning = await writeJson('.mcp.json', {
        mcpServers: { api: { type: 'http', url, headers: { 'X-Own': 'own' } } },
      });
      const losing = await writeJson('overlay.json', {
        mcpServers: { api: { type: 'http', url, headers: { Authorization: 'Bearer secret' } } },
      });

      const service = new ConfigFetcherService({
        host: createNodeProxyHost(),
        configSources: [{ path: winning }, { path: losing, mergeStrategy: 'merge-deep' }],
      });
      const config = await service.fetchConfiguration();

      expect((config.mcpServers.api.config as { headers?: Record<string, string> }).headers).toEqual({
        'X-Own': 'own',
        Authorization: 'Bearer secret',
      });
    });
  });

  describe('backwards compatibility', () => {
    it('treats configFilePath as a single layer', async () => {
      const single = await writeJson('mcp-config.json', { mcpServers: { alpha: stdioServer('alpha') } });

      const service = new ConfigFetcherService({ host: createNodeProxyHost(), configFilePath: single });
      const config = await service.fetchConfiguration();

      expect(Object.keys(config.mcpServers)).toEqual(['alpha']);
    });

    it('prefers configSources when both inputs are supplied', async () => {
      const ignored = await writeJson('ignored.json', { mcpServers: { ignored: stdioServer('ignored') } });
      const used = await writeJson('used.json', { mcpServers: { used: stdioServer('used') } });

      const service = new ConfigFetcherService({
        host: createNodeProxyHost(),
        configFilePath: ignored,
        configSources: [{ path: used }],
      });
      const config = await service.fetchConfiguration();

      expect(Object.keys(config.mcpServers)).toEqual(['used']);
    });
  });
});
