import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { AGENT_PLUGIN_MCP_SCHEMA_URL, type PoMcpAgentPluginProjectionSource } from '@agimon-ai/po-core/mcpProjection';
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-core/platform';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Effect, Path } from 'effect';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  type NormalizeAgentPluginMcpOptions,
  type NormalizedAgentPluginMcpSource,
  normalizeAgentPluginMcpSourceAsync,
  pluginMcpSourceAsync,
} from '../src/services/agentPluginMcp';
import { isInside, normalizeEnvironment, workingDirectoryCandidate } from '../src/services/agentPluginMcp/normalize';
import { testFs, ioContext } from './testFs';

type Normalizer = (
  source: PoMcpAgentPluginProjectionSource,
  options: NormalizeAgentPluginMcpOptions,
) => Promise<NormalizedAgentPluginMcpSource>;

let temporaryDirectory: string;
let pluginRoot: string;
let pluginDataDirectory: string;
let stagingDirectory: string;

function writeConfig(config: unknown): PoMcpAgentPluginProjectionSource {
  const configPath = path.join(pluginRoot, 'mcp.json');
  const contents = `${JSON.stringify(config, null, 2)}\n`;
  fs.writeFileSync(configPath, contents);
  return {
    sourceId: 'plugin:design:mcp',
    owner: 'plugin',
    format: 'agent-plugin-v1',
    pluginId: 'design',
    pluginRoot,
    pluginDataDirectory,
    configPath,
    contentDigest: createHash('sha256').update(contents).digest('hex'),
    mcpSchemaUrl: AGENT_PLUGIN_MCP_SCHEMA_URL,
  };
}

beforeEach(() => {
  temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'po-agent-plugin-mcp-'));
  pluginRoot = path.join(temporaryDirectory, 'plugin');
  pluginDataDirectory = path.join(temporaryDirectory, 'data');
  stagingDirectory = path.join(temporaryDirectory, 'staging');
  fs.mkdirSync(path.join(pluginRoot, 'bin'), { recursive: true });
  fs.mkdirSync(path.join(pluginDataDirectory, 'workspace'), { recursive: true });
  fs.writeFileSync(path.join(pluginRoot, 'bin', 'server'), '#!/bin/sh\n');
  fs.chmodSync(path.join(pluginRoot, 'bin', 'server'), 0o755);
});

afterEach(() => {
  fs.rmSync(temporaryDirectory, { recursive: true, force: true });
});

describe.each<[string, Normalizer]>([
  [
    'async',
    (source, options) => {
      const platform = createNodePlatform();
      return normalizeAgentPluginMcpSourceAsync(
        platform.env(temporaryDirectory),
        source,
        { ...options, path: platform.path, hostProcess: platform.hostProcess },
        BACKGROUND_CONTEXT,
      );
    },
  ],
])('normalizeAgentPluginMcpSource (%s)', (_name, run) => {
  function normalize(source: PoMcpAgentPluginProjectionSource, allowedServers?: readonly string[]) {
    return run(source, { stagingDirectory, allowedServers });
  }

  it('expands only portable placeholders and stages an owner-only internal layer', async () => {
    const source = writeConfig({
      $schema: AGENT_PLUGIN_MCP_SCHEMA_URL,
      mcpServers: {
        design: {
          type: 'stdio',
          command: './bin/server',
          args: ['--plugin=${PLUGIN_ROOT}', '${HOME}/literal'],
          env: { CACHE: '${PLUGIN_DATA}/cache', UNTOUCHED: '${HOME}' },
          cwd: '${PLUGIN_DATA}/workspace',
        },
      },
    });

    const result = await normalize(source);

    expect(result.diagnostics).toEqual([]);
    expect(result.configSource).toEqual({
      path: expect.stringMatching(/agent-plugin-mcp-[a-f0-9]+\.internal\.json$/u),
      format: 'internal',
      cacheKey: expect.stringMatching(/^[a-f0-9]{64}$/u),
    });
    const staged = JSON.parse(fs.readFileSync(result.configSource!.path, 'utf8'));
    expect(staged.mcpServers.design).toEqual({
      name: 'design',
      transport: 'stdio',
      config: {
        command: fs.realpathSync(path.join(pluginRoot, 'bin', 'server')),
        args: [`--plugin=${fs.realpathSync(pluginRoot)}`, '${HOME}/literal'],
        env: {
          CACHE: `${fs.realpathSync(pluginDataDirectory)}/cache`,
          UNTOUCHED: '${HOME}',
          PLUGIN_ROOT: fs.realpathSync(pluginRoot),
          PLUGIN_DATA: fs.realpathSync(pluginDataDirectory),
        },
        cwd: fs.realpathSync(path.join(pluginDataDirectory, 'workspace')),
      },
    });
    expect(fs.statSync(result.configSource!.path).mode & 0o777).toBe(0o600);
    expect(result.claudeConfig.mcpServers.design).toEqual(
      expect.objectContaining({ type: 'stdio', cwd: fs.realpathSync(path.join(pluginDataDirectory, 'workspace')) }),
    );

    fs.chmodSync(result.configSource!.path, 0o644);
    fs.chmodSync(stagingDirectory, 0o755);
    const repeated = await normalize(source);
    expect(repeated.configSource?.path).toBe(result.configSource!.path);
    expect(fs.statSync(result.configSource!.path).mode & 0o777).toBe(0o600);
    expect(fs.statSync(stagingDirectory).mode & 0o777).toBe(0o700);
  });

  it('keeps definitions-cache identity stable across private staging directories', async () => {
    const source = writeConfig({
      $schema: AGENT_PLUGIN_MCP_SCHEMA_URL,
      mcpServers: { portable: { type: 'stdio', command: 'node' } },
    });
    const first = await run(source, {
      stagingDirectory: path.join(temporaryDirectory, 'run-a'),
    });
    const second = await run(source, {
      stagingDirectory: path.join(temporaryDirectory, 'run-b'),
    });

    expect(first.configSource?.path).not.toBe(second.configSource?.path);
    expect(first.configSource?.cacheKey).toBe(second.configSource?.cacheKey);
  });

  it('invalidates definitions-cache identity when the plugin root or data directory changes', async () => {
    const source = writeConfig({
      $schema: AGENT_PLUGIN_MCP_SCHEMA_URL,
      mcpServers: { portable: { type: 'stdio', command: 'node' } },
    });
    const original = await run(source, {
      stagingDirectory: path.join(temporaryDirectory, 'run-original'),
    });

    const relocatedDataDirectory = path.join(temporaryDirectory, 'relocated-data');
    fs.mkdirSync(relocatedDataDirectory);
    const relocatedData = await run(
      { ...source, pluginDataDirectory: relocatedDataDirectory },
      { stagingDirectory: path.join(temporaryDirectory, 'run-data') },
    );

    const relocatedPluginRoot = path.join(temporaryDirectory, 'relocated-plugin');
    fs.mkdirSync(relocatedPluginRoot);
    const relocatedConfigPath = path.join(relocatedPluginRoot, 'mcp.json');
    fs.copyFileSync(source.configPath, relocatedConfigPath);
    const relocatedPlugin = await run(
      { ...source, pluginRoot: relocatedPluginRoot, configPath: relocatedConfigPath },
      { stagingDirectory: path.join(temporaryDirectory, 'run-plugin') },
    );

    expect(relocatedData.configSource?.cacheKey).not.toBe(original.configSource?.cacheKey);
    expect(relocatedPlugin.configSource?.cacheKey).not.toBe(original.configSource?.cacheKey);
  });

  it('isolates invalid server entries while keeping valid transports', async () => {
    const source = writeConfig({
      $schema: AGENT_PLUGIN_MCP_SCHEMA_URL,
      mcpServers: {
        valid: { type: 'streamable-http', url: 'https://mcp.example.test/v1', headers: { Authorization: 'ok' } },
        insecure: { type: 'streamable-http', url: 'http://mcp.example.test/v1' },
        reserved: { type: 'stdio', command: 'node', env: { PLUGIN_ROOT: 'forged' } },
      },
    });

    const result = await normalize(source);

    expect(result.serverNames).toEqual(['valid']);
    expect(result.droppedServers).toEqual(['insecure', 'reserved']);
    expect(result.diagnostics).toEqual([
      expect.stringContaining('non-loopback MCP URLs must use https'),
      expect.stringContaining('env key "PLUGIN_ROOT" is reserved'),
    ]);
    expect(result.claudeConfig.mcpServers.valid).toEqual({
      type: 'http',
      url: 'https://mcp.example.test/v1',
      headers: { Authorization: 'ok' },
    });
  });

  it('rejects a projected source whose bytes changed', async () => {
    const source = writeConfig({ $schema: AGENT_PLUGIN_MCP_SCHEMA_URL, mcpServers: {} });
    fs.appendFileSync(source.configPath, ' ');

    const result = await normalize(source);

    expect(result.configSource).toBeUndefined();
    expect(result.diagnostics).toEqual([expect.stringContaining('content digest does not match')]);
  });

  it('contains relative commands after resolving symlinks', async () => {
    const outside = path.join(temporaryDirectory, 'outside-command');
    fs.writeFileSync(outside, '#!/bin/sh\n');
    fs.symlinkSync(outside, path.join(pluginRoot, 'bin', 'escape'));
    const source = writeConfig({
      $schema: AGENT_PLUGIN_MCP_SCHEMA_URL,
      mcpServers: { escape: { type: 'stdio', command: './bin/escape' } },
    });

    const result = await normalize(source);

    expect(result.serverNames).toEqual([]);
    expect(result.droppedServers).toEqual(['escape']);
    expect(result.diagnostics).toEqual([expect.stringContaining('escapes its allowed plugin directory')]);
  });

  it('skips a relative command that is not executable', async () => {
    fs.writeFileSync(path.join(pluginRoot, 'bin', 'not-executable'), '#!/bin/sh\n', { mode: 0o600 });
    const source = writeConfig({
      $schema: AGENT_PLUGIN_MCP_SCHEMA_URL,
      mcpServers: { blocked: { type: 'stdio', command: './bin/not-executable' } },
    });

    const result = await normalize(source);

    expect(result.serverNames).toEqual([]);
    expect(result.diagnostics).toEqual([expect.stringContaining('must resolve to an executable file')]);
  });

  it('applies the domain allowlist before staging', async () => {
    const source = writeConfig({
      $schema: AGENT_PLUGIN_MCP_SCHEMA_URL,
      mcpServers: {
        keep: { type: 'stdio', command: 'node' },
        drop: { type: 'sse', url: 'http://127.0.0.1:3000/events' },
      },
    });

    const result = await normalize(source, ['keep']);

    expect(result.serverNames).toEqual(['keep']);
    expect(result.droppedServers).toEqual(['drop']);
    expect(Object.keys(result.claudeConfig.mcpServers)).toEqual(['keep']);
  });
});

it('uses the injected Windows dialect for plugin confinement, cwd and reserved environment keys', () => {
  const windows = Path.make({ ...Effect.runSync(Effect.provide(Path.Path, Path.layer)), ...path.win32 });
  const root = 'C:\\plugins\\demo';
  const data = '\\\\host\\share\\data';
  expect(isInside(windows, root, 'c:\\PLUGINS\\demo\\bin')).toBe(true);
  expect(isInside(windows, root, 'C:\\plugins\\demo-other')).toBe(false);
  expect(isInside(windows, root, 'D:\\plugins\\demo')).toBe(false);
  expect(isInside(windows, data, '\\\\host\\other\\data')).toBe(false);
  expect(workingDirectoryCandidate(windows, '${PLUGIN_DATA}/work', root, data)).toEqual({
    base: data,
    candidate: path.win32.resolve(data, 'work'),
  });
  expect(() => normalizeEnvironment(windows, { plugin_root: 'other' }, root, data)).toThrow(/reserved/u);
});

describe('pluginMcpSourceAsync', () => {
  it('matches pluginMcpSource for native and agent-plugin-v1 plugins and skips symlinks or disabled plugins', async () => {
    const platform = createNodePlatform();
    const env = platform.env(temporaryDirectory);
    const dataRoot = path.join(temporaryDirectory, 'plugin-data');

    // Missing config returns undefined.
    expect(
      await pluginMcpSourceAsync(env, { directory: pluginRoot }, dataRoot, BACKGROUND_CONTEXT, platform.path),
    ).toBeUndefined();

    // Native .mcp.json matches sync pluginMcpSource.
    fs.writeFileSync(path.join(pluginRoot, '.mcp.json'), JSON.stringify({ mcpServers: { demo: { command: 'node' } } }));
    const nativeAsync = await pluginMcpSourceAsync(
      env,
      { directory: pluginRoot },
      dataRoot,
      BACKGROUND_CONTEXT,
      platform.path,
    );
    const nativeSync = await pluginMcpSourceAsync(
      testFs,
      { directory: pluginRoot },
      dataRoot,
      ioContext,
      platform.path,
    );
    expect(nativeAsync).toEqual(nativeSync);
    expect(nativeAsync?.format).toBe('native');

    // Disabled mcp: false returns undefined.
    expect(
      await pluginMcpSourceAsync(
        env,
        { directory: pluginRoot, mcp: false },
        dataRoot,
        BACKGROUND_CONTEXT,
        platform.path,
      ),
    ).toBeUndefined();

    // Agent plugin v1 with root plugin.json + mcp.json matches sync pluginMcpSource.
    fs.writeFileSync(
      path.join(pluginRoot, 'plugin.json'),
      JSON.stringify({ $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json', name: 'demo' }),
    );
    fs.writeFileSync(
      path.join(pluginRoot, 'mcp.json'),
      JSON.stringify({ $schema: AGENT_PLUGIN_MCP_SCHEMA_URL, mcpServers: {} }),
    );
    const agentAsync = await pluginMcpSourceAsync(
      env,
      { directory: pluginRoot },
      dataRoot,
      BACKGROUND_CONTEXT,
      platform.path,
    );
    const agentSync = await pluginMcpSourceAsync(testFs, { directory: pluginRoot }, dataRoot, ioContext, platform.path);
    expect(agentAsync).toEqual(agentSync);
    expect(agentAsync?.format).toBe('agent-plugin-v1');

    // Symlinked mcp.json is ignored.
    const outside = path.join(temporaryDirectory, 'outside-mcp.json');
    fs.writeFileSync(outside, JSON.stringify({ $schema: AGENT_PLUGIN_MCP_SCHEMA_URL, mcpServers: {} }));
    fs.rmSync(path.join(pluginRoot, 'mcp.json'));
    fs.symlinkSync(outside, path.join(pluginRoot, 'mcp.json'));
    expect(
      await pluginMcpSourceAsync(env, { directory: pluginRoot }, dataRoot, BACKGROUND_CONTEXT, platform.path),
    ).toBeUndefined();
  });
});
