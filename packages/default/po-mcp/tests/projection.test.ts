import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';

import { AGENT_PLUGIN_MCP_SCHEMA_URL, type PoMcpProjection } from '@agimon-ai/po-core/mcpProjection';
import { afterEach, describe, expect, it } from 'vitest';

import { buildMcpConfigGroups } from '../src/services/configSources';
import { mcpSessionConfigFromProjection } from '../src/services/projection';
import { hostFs, path } from './hostPath';

const temporaryDirectories: string[] = [];

function temporaryDirectory(): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'po-mcp-projection-'));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

describe('mcpSessionConfigFromProjection', () => {
  it('preserves the projection as the authoritative session input', async () => {
    const projection: PoMcpProjection = {
      version: 1,
      enabled: true,
      fingerprint: 'projection-1',
      repoRoot: '/repo',
      stagingDirectory: '/run/mcp',
      generatedConfigPath: '/run/mcp.json',
      sources: [
        {
          sourceId: 'repository:mcp',
          owner: 'repository',
          format: 'native',
          configPath: '/repo/.mcp.json',
          contentDigest: 'digest',
        },
      ],
      allowlist: { servers: ['pencil'], proxy: ['logs'] },
    };

    expect(await mcpSessionConfigFromProjection(projection, undefined, undefined, path, hostFs)).toEqual({
      enabled: true,
      repoRoot: '/repo',
      stagingDirectory: '/run/mcp',
      generatedConfigPath: '/run/mcp.json',
      sources: projection.sources,
      allowlist: { servers: ['pencil'], proxy: ['logs'] },
    });
  });

  it('uses the exact session directory for repository MCP while preserving selected plugin sources', async () => {
    const repoRoot = temporaryDirectory();
    const cwd = path.join(repoRoot, 'subdir');
    fs.mkdirSync(cwd);
    const rootConfig = path.join(repoRoot, '.mcp.json');
    const sessionConfig = path.join(cwd, '.mcp.json');
    const pluginConfig = path.join(repoRoot, 'plugin.mcp.json');
    const rootContents = JSON.stringify({ mcpServers: { parentOnly: { command: 'parent' } } });
    const sessionContents = JSON.stringify({ mcpServers: { sessionOnly: { command: 'session' } } });
    const pluginContents = JSON.stringify({ mcpServers: { pluginOnly: { command: 'plugin' } } });
    fs.writeFileSync(rootConfig, rootContents);
    fs.writeFileSync(sessionConfig, sessionContents);
    fs.writeFileSync(pluginConfig, pluginContents);
    const configuration = await mcpSessionConfigFromProjection(
      {
        version: 1,
        enabled: true,
        fingerprint: 'initial',
        repoRoot,
        stagingDirectory: path.join(repoRoot, 'staging'),
        generatedConfigPath: path.join(repoRoot, 'staging', 'mcp.json'),
        sources: [
          {
            sourceId: 'repository:root',
            owner: 'repository',
            format: 'native',
            configPath: rootConfig,
            contentDigest: createHash('sha256').update(rootContents).digest('hex'),
          },
          {
            sourceId: 'plugin:selected',
            owner: 'plugin',
            format: 'native',
            configPath: pluginConfig,
            contentDigest: createHash('sha256').update(pluginContents).digest('hex'),
          },
        ],
      },
      cwd,
      undefined,
      path,
      hostFs,
    );
    expect(configuration.repoRoot).toBe(cwd);
    expect(configuration.generatedConfigPath).toBeUndefined();
    expect((await buildMcpConfigGroups(configuration, path, hostFs)).sessionLocal.serverNames).toEqual([
      'pluginOnly',
      'sessionOnly',
    ]);
  });
  it('does not fall back to a repository config for an explicit disabled projection', async () => {
    const repoRoot = temporaryDirectory();
    fs.writeFileSync(
      path.join(repoRoot, '.mcp.json'),
      JSON.stringify({ mcpServers: { ambient: { type: 'stdio', command: 'ambient-server' } } }),
    );
    const configuration = await mcpSessionConfigFromProjection(
      {
        version: 1,
        enabled: false,
        fingerprint: 'disabled',
        repoRoot,
        stagingDirectory: path.join(repoRoot, '.staging'),
        sources: [],
      },
      undefined,
      undefined,
      path,
    );

    const groups = await buildMcpConfigGroups(configuration, path, hostFs);

    expect(groups.sessionLocal.configSources).toEqual([]);
    expect(groups.shared.configSources).toEqual([]);
    expect(groups.sessionLocal.serverNames).toEqual([]);
  });

  it('turns projected Agent Plugin sources into explicitly internal runtime layers', async () => {
    const repoRoot = temporaryDirectory();
    const pluginRoot = path.join(repoRoot, 'plugin');
    const pluginDataDirectory = path.join(repoRoot, 'plugin-data');
    const stagingDirectory = path.join(repoRoot, '.staging');
    fs.mkdirSync(pluginRoot);
    const contents = JSON.stringify({
      $schema: AGENT_PLUGIN_MCP_SCHEMA_URL,
      mcpServers: {
        portable: { type: 'stdio', command: 'node' },
        remote: { type: 'streamable-http', url: 'https://example.test/mcp' },
      },
    });
    const configPath = path.join(pluginRoot, 'mcp.json');
    fs.writeFileSync(configPath, contents);
    const configuration = await mcpSessionConfigFromProjection(
      {
        version: 1,
        enabled: true,
        fingerprint: 'agent-plugin',
        repoRoot,
        stagingDirectory,
        sources: [
          {
            sourceId: 'plugin:portable',
            owner: 'plugin',
            format: 'agent-plugin-v1',
            pluginId: 'portable',
            pluginRoot,
            pluginDataDirectory,
            configPath,
            contentDigest: createHash('sha256').update(contents).digest('hex'),
            mcpSchemaUrl: AGENT_PLUGIN_MCP_SCHEMA_URL,
          },
        ],
      },
      undefined,
      undefined,
      path,
    );

    const groups = await buildMcpConfigGroups(configuration, path, hostFs);

    expect(groups.sessionLocal.serverNames).toEqual(['portable', 'remote']);
    expect(groups.serverOrigins?.portable?.oauthEligible).toBe(false);
    expect(groups.serverOrigins?.remote?.oauthEligible).toBe(true);
    expect(groups.sessionLocal.configSources).toEqual([
      {
        path: expect.stringContaining('agent-plugin-mcp-'),
        format: 'internal',
        cacheKey: expect.stringMatching(/^[a-f0-9]{64}$/u),
      },
    ]);
  });
});

describe('a live projection for settings', () => {
  it('reads the repository and user files as they are now, user first', async () => {
    const repoRoot = temporaryDirectory();
    const userConfig = path.join(temporaryDirectory(), 'mcp.json');
    const staged = JSON.stringify({ mcpServers: { old: { command: 'old' } } });
    fs.writeFileSync(path.join(repoRoot, '.mcp.json'), staged);
    const projection: PoMcpProjection = {
      version: 1,
      enabled: true,
      fingerprint: 'staged',
      repoRoot,
      stagingDirectory: path.join(repoRoot, 'staging'),
      sources: [
        {
          sourceId: 'repository:.mcp.json',
          owner: 'repository',
          format: 'native',
          configPath: path.join(repoRoot, '.mcp.json'),
          contentDigest: createHash('sha256').update(staged).digest('hex'),
        },
      ],
    };
    // Both files change after the sync: a server added from settings.
    fs.writeFileSync(path.join(repoRoot, '.mcp.json'), JSON.stringify({ mcpServers: { added: { command: 'new' } } }));
    fs.writeFileSync(userConfig, JSON.stringify({ mcpServers: { mine: { type: 'http', url: 'https://x.test/mcp' } } }));

    const groups = await buildMcpConfigGroups(
      {
        ...(await mcpSessionConfigFromProjection(projection, repoRoot, { userConfigPath: userConfig }, path, hostFs)),
        stagingDirectory: path.join(repoRoot, 'staging'),
      },
      path,
      hostFs,
    );

    expect(groups.diagnostics).toEqual([]);
    expect(groups.sessionLocal.serverNames).toEqual(['mine', 'added']);
  });

  it('keeps the staged sources for a session', async () => {
    const repoRoot = temporaryDirectory();
    const projection: PoMcpProjection = {
      version: 1,
      enabled: true,
      fingerprint: 'staged',
      repoRoot,
      stagingDirectory: path.join(repoRoot, 'staging'),
      sources: [],
    };
    fs.writeFileSync(path.join(repoRoot, '.mcp.json'), JSON.stringify({ mcpServers: { later: { command: 'x' } } }));

    expect((await mcpSessionConfigFromProjection(projection, undefined, undefined, path, hostFs)).sources).toEqual([]);
  });
});
