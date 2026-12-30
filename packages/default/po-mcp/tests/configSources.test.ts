import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parse as parseYaml } from 'yaml';

import { buildMcpConfigGroups, PROXY_SERVER_NAME, resolveSharedConfigPath } from '../src/services/configSources';
import { definitionsCachePath } from '../src/services/mcpRuntime';
import { repositoryMcpScope } from '../src/services/mcpScope';
import { configFiles, hostFs, hostRuntime, path } from './hostPath';

let repoRoot: string;
let stagingDirectory: string;

function writeJson(relativePath: string, value: unknown): string {
  const target = path.join(repoRoot, relativePath);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, JSON.stringify(value, null, 2));
  return target;
}

function rootConfig(servers: Record<string, unknown> = {}): void {
  writeJson('.mcp.json', {
    mcpServers: {
      [PROXY_SERVER_NAME]: {
        type: 'stdio',
        command: 'npx',
        args: ['-y', '@agimon-ai/mcp-proxy@latest', 'mcp-serve', '--config', './mcp-config.yaml'],
      },
      ...servers,
    },
  });
}

function readServers(configPath: string): string[] {
  const content = fs.readFileSync(configPath, 'utf8');
  const parsed = (configPath.endsWith('.yaml') ? parseYaml(content) : JSON.parse(content)) as {
    mcpServers: Record<string, unknown>;
  };
  return Object.keys(parsed.mcpServers);
}

beforeEach(() => {
  repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'po-mcp-repo-'));
  stagingDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'po-mcp-stage-'));
});

afterEach(() => {
  fs.rmSync(repoRoot, { recursive: true, force: true });
  fs.rmSync(stagingDirectory, { recursive: true, force: true });
});

it('uses the injected host path for repository scope and configuration discovery', async () => {
  const join = vi.fn((...parts: string[]) => path.join(...parts));
  await buildMcpConfigGroups({ repoRoot, stagingDirectory }, { ...path, join }, hostFs);
  expect(join).toHaveBeenCalledWith(repoRoot, '.git');
  expect(join).toHaveBeenCalledWith(repoRoot, '.mcp.json');
});

describe('resolveSharedConfigPath', () => {
  it('reads the path off the proxy entry so a relocated config still resolves', async () => {
    rootConfig();
    fs.writeFileSync(path.join(repoRoot, 'mcp-config.yaml'), 'mcpServers: {}\n');

    expect(await resolveSharedConfigPath(repoRoot, path, hostFs)).toBe(path.join(repoRoot, 'mcp-config.yaml'));
  });

  it('follows a non-default location declared on the proxy entry', async () => {
    writeJson('.mcp.json', {
      mcpServers: {
        [PROXY_SERVER_NAME]: {
          type: 'stdio',
          command: 'npx',
          args: ['mcp-serve', '--config', './config/upstreams.yaml'],
        },
      },
    });
    fs.mkdirSync(path.join(repoRoot, 'config'));
    fs.writeFileSync(path.join(repoRoot, 'config', 'upstreams.yaml'), 'mcpServers: {}\n');

    expect(await resolveSharedConfigPath(repoRoot, path, hostFs)).toBe(path.join(repoRoot, 'config', 'upstreams.yaml'));
  });

  it('accepts the former agiflow-proxy wrapper name', async () => {
    writeJson('.mcp.json', {
      mcpServers: {
        'agiflow-proxy': {
          command: 'mcp-proxy',
          args: ['mcp-serve', '--config', './config/upstreams.yaml'],
        },
      },
    });
    fs.mkdirSync(path.join(repoRoot, 'config'));
    fs.writeFileSync(path.join(repoRoot, 'config', 'upstreams.yaml'), 'mcpServers: {}\n');

    expect(await resolveSharedConfigPath(repoRoot, path, hostFs)).toBe(path.join(repoRoot, 'config', 'upstreams.yaml'));
  });

  it('surfaces repository config read failures instead of selecting a fallback', async () => {
    fs.mkdirSync(path.join(repoRoot, '.mcp.json'));
    await expect(resolveSharedConfigPath(repoRoot, path, hostFs)).rejects.toMatchObject({ code: 'EISDIR' });
  });

  it('surfaces an inaccessible config target rather than treating it as missing', async () => {
    fs.symlinkSync('mcp-config.yaml', path.join(repoRoot, 'mcp-config.yaml'));
    await expect(resolveSharedConfigPath(repoRoot, path, hostFs)).rejects.toMatchObject({ code: 'ELOOP' });
  });

  it('reports nothing when the declared config is missing', async () => {
    rootConfig();

    expect(await resolveSharedConfigPath(repoRoot, path, hostFs)).toBeUndefined();
  });
});

describe('repositoryMcpScope', () => {
  it('uses the submodule git directory when commondir is absent', async () => {
    fs.writeFileSync(path.join(repoRoot, '.git'), 'gitdir: metadata');
    const directory = path.join(repoRoot, 'metadata');
    fs.mkdirSync(directory);
    await expect(repositoryMcpScope(repoRoot, path, configFiles)).resolves.toBe(
      await repositoryMcpScope(directory, path, configFiles),
    );
  });

  it('rejects a non-directory repository root', async () => {
    await expect(repositoryMcpScope(writeJson('file', {}), path, configFiles)).rejects.toMatchObject({
      code: 'ENOTDIR',
    });
  });

  it('rejects a circular git directory link', async () => {
    fs.symlinkSync('.git', path.join(repoRoot, '.git'));
    await expect(repositoryMcpScope(repoRoot, path, configFiles)).rejects.toMatchObject({ code: 'ELOOP' });
  });

  it('does not treat unreadable commondir metadata as a submodule', async () => {
    fs.writeFileSync(path.join(repoRoot, '.git'), 'gitdir: metadata');
    fs.mkdirSync(path.join(repoRoot, 'metadata', 'commondir'), { recursive: true });
    await expect(repositoryMcpScope(repoRoot, path, configFiles)).rejects.toMatchObject({ code: 'EISDIR' });
  });
});

describe('buildMcpConfigGroups', () => {
  it('keeps the shared config out of the session group', async () => {
    rootConfig({ pencil: { type: 'stdio', command: 'pencil' } });
    fs.writeFileSync(path.join(repoRoot, 'mcp-config.yaml'), 'mcpServers: {}\n');

    const groups = await buildMcpConfigGroups({ repoRoot, stagingDirectory }, path, hostFs);

    expect(groups.shared.configSources.map((source) => source.path)).toEqual([path.join(repoRoot, 'mcp-config.yaml')]);
    expect(groups.shared.serverNames).toEqual([]);
    expect(groups.sessionLocal.configSources).toHaveLength(1);
    expect(groups.sessionLocal.configSources[0]?.path).not.toContain('mcp-config.yaml');
  });

  it('strips proxy wrappers so Po never exposes or spawns them', async () => {
    rootConfig({
      'agiflow-proxy': { type: 'stdio', command: 'legacy-proxy' },
      pencil: { type: 'stdio', command: 'pencil' },
    });

    const groups = await buildMcpConfigGroups({ repoRoot, stagingDirectory }, path, hostFs);

    expect(readServers(groups.sessionLocal.configSources[0]!.path)).toEqual(['pencil']);
    expect(groups.droppedServers).toEqual(expect.arrayContaining([PROXY_SERVER_NAME, 'agiflow-proxy']));
  });

  it('also strips a nested proxy wrapper from the referenced upstream config', async () => {
    rootConfig();
    fs.writeFileSync(
      path.join(repoRoot, 'mcp-config.yaml'),
      'mcpServers:\n  mcp-proxy:\n    command: nested-proxy\n  log-sink:\n    command: log-sink\n',
    );

    const groups = await buildMcpConfigGroups({ repoRoot, stagingDirectory }, path, hostFs);

    expect(readServers(groups.shared.configSources[0]!.path)).toEqual(['log-sink']);
    expect(groups.shared.serverNames).toEqual(['log-sink']);
    expect(groups.droppedServers).toContain(PROXY_SERVER_NAME);
  });

  it('leaves the repository .mcp.json on disk untouched', async () => {
    rootConfig({ pencil: { type: 'stdio', command: 'pencil' } });

    await buildMcpConfigGroups({ repoRoot, stagingDirectory }, path, hostFs);

    expect(readServers(path.join(repoRoot, '.mcp.json'))).toContain(PROXY_SERVER_NAME);
  });

  it('orders plugin layers after the repository layer', async () => {
    rootConfig({ pencil: { type: 'stdio', command: 'pencil' } });
    const pluginConfig = writeJson('plugins/design/.mcp.json', {
      mcpServers: { rive: { type: 'stdio', command: 'rive' } },
    });

    const groups = await buildMcpConfigGroups(
      { repoRoot, stagingDirectory, pluginConfigPaths: [pluginConfig] },
      path,
      hostFs,
    );

    expect(groups.sessionLocal.configSources).toHaveLength(2);
    // The plugin layer carries no proxy entry, so it needs no filtered copy.
    expect(groups.sessionLocal.configSources[1]?.path).toBe(pluginConfig);
  });

  it('invalidates warm definitions when a projected native path changes content', async () => {
    const configPath = writeJson('.mcp.json', {
      mcpServers: { design: { type: 'stdio', command: 'design-v1' } },
    });
    const firstContents = fs.readFileSync(configPath);
    const first = await buildMcpConfigGroups(
      {
        repoRoot,
        stagingDirectory,
        sources: [
          {
            sourceId: 'repository:mcp',
            owner: 'repository',
            format: 'native',
            configPath,
            contentDigest: createHash('sha256').update(firstContents).digest('hex'),
          },
        ],
      },
      path,
      hostFs,
    );
    writeJson('.mcp.json', {
      mcpServers: { design: { type: 'http', url: 'https://mcp.example.test/v2' } },
    });
    const secondContents = fs.readFileSync(configPath);
    const second = await buildMcpConfigGroups(
      {
        repoRoot,
        stagingDirectory,
        sources: [
          {
            sourceId: 'repository:mcp',
            owner: 'repository',
            format: 'native',
            configPath,
            contentDigest: createHash('sha256').update(secondContents).digest('hex'),
          },
        ],
      },
      path,
      hostFs,
    );

    expect(first.sessionLocal.configSources[0]?.path).toBe(second.sessionLocal.configSources[0]?.path);
    expect(first.sessionLocal.configSources[0]?.cacheKey).not.toBe(second.sessionLocal.configSources[0]?.cacheKey);
    expect(definitionsCachePath(first.sessionLocal.configSources, path, hostRuntime.homeDirectory)).not.toBe(
      definitionsCachePath(second.sessionLocal.configSources, path, hostRuntime.homeDirectory),
    );
  });

  it('retains the canonical native origin in cache identity', async () => {
    const value = { mcpServers: { design: { type: 'stdio', command: './bin/server' } } };
    const firstPath = writeJson('first/.mcp.json', value);
    const secondPath = writeJson('second/.mcp.json', value);
    const contentDigest = createHash('sha256').update(fs.readFileSync(firstPath)).digest('hex');
    const groupsFor = async (configPath: string) =>
      await buildMcpConfigGroups(
        {
          repoRoot,
          stagingDirectory,
          sources: [
            {
              sourceId: 'repository:mcp',
              owner: 'repository',
              format: 'native',
              configPath,
              contentDigest,
            },
          ],
        },
        path,
        hostFs,
      );

    expect((await groupsFor(firstPath)).sessionLocal.configSources[0]?.cacheKey).not.toBe(
      (await groupsFor(secondPath)).sessionLocal.configSources[0]?.cacheKey,
    );
  });

  it('skips plugin layers that do not exist', async () => {
    rootConfig();

    const groups = await buildMcpConfigGroups(
      {
        repoRoot,
        stagingDirectory,
        pluginConfigPaths: [path.join(repoRoot, 'plugins/absent/.mcp.json')],
      },
      path,
      hostFs,
    );

    expect(groups.sessionLocal.configSources).toHaveLength(1);
  });

  it('gives two plugins with the same basename distinct filtered copies', async () => {
    rootConfig();
    const first = writeJson('plugins/a/.mcp.json', {
      mcpServers: { keep: { type: 'stdio', command: 'a' }, drop: { type: 'stdio', command: 'a' } },
    });
    const second = writeJson('plugins/b/.mcp.json', {
      mcpServers: { keep: { type: 'stdio', command: 'b' }, drop: { type: 'stdio', command: 'b' } },
    });

    const groups = await buildMcpConfigGroups(
      {
        repoRoot,
        stagingDirectory,
        pluginConfigPaths: [first, second],
        allowlist: { servers: ['keep'] },
      },
      path,
      hostFs,
    );

    const [, firstStaged, secondStaged] = groups.sessionLocal.configSources.map((source) => source.path);
    expect(firstStaged).not.toBe(secondStaged);
    expect(JSON.parse(fs.readFileSync(firstStaged, 'utf8')).mcpServers.keep.command).toBe('a');
    expect(JSON.parse(fs.readFileSync(secondStaged, 'utf8')).mcpServers.keep.command).toBe('b');
  });

  describe('domain allowlist', () => {
    it('removes disallowed servers from the layer so they are never spawned', async () => {
      rootConfig({
        pencil: { type: 'stdio', command: 'pencil' },
        xcode: { type: 'stdio', command: 'xcrun' },
      });

      const groups = await buildMcpConfigGroups(
        { repoRoot, stagingDirectory, allowlist: { servers: ['pencil'] } },
        path,
        hostFs,
      );

      expect(readServers(groups.sessionLocal.configSources[0]!.path)).toEqual(['pencil']);
      expect(groups.droppedServers).toEqual(expect.arrayContaining([PROXY_SERVER_NAME, 'xcode']));
    });

    it('writes the filtered copy owner-only', async () => {
      rootConfig({ pencil: { type: 'stdio', command: 'pencil' } });

      const groups = await buildMcpConfigGroups(
        { repoRoot, stagingDirectory, allowlist: { servers: ['pencil'] } },
        path,
        hostFs,
      );

      const mode = fs.statSync(groups.sessionLocal.configSources[0]!.path).mode & 0o777;
      expect(mode.toString(8)).toBe('600');
    });

    it('treats an empty server list as keeping everything', async () => {
      rootConfig({ pencil: { type: 'stdio', command: 'pencil' }, xcode: { type: 'stdio', command: 'xcrun' } });

      const groups = await buildMcpConfigGroups(
        { repoRoot, stagingDirectory, allowlist: { servers: [] } },
        path,
        hostFs,
      );

      expect(readServers(groups.sessionLocal.configSources[0]!.path)).toEqual(['pencil', 'xcode']);
    });

    it('filters upstreams before the embedded client can connect to them', async () => {
      rootConfig();
      const upstreamConfig = path.join(repoRoot, 'mcp-config.yaml');
      fs.writeFileSync(
        upstreamConfig,
        'mcpServers:\n  log-sink:\n    command: log-sink\n  browse-tool:\n    command: browse-tool\n',
      );

      const groups = await buildMcpConfigGroups(
        {
          repoRoot,
          stagingDirectory,
          allowlist: { servers: [], proxy: ['log-sink'] },
        },
        path,
        hostFs,
      );

      expect(groups.shared.configSources[0]?.path).not.toBe(upstreamConfig);
      expect(readServers(groups.shared.configSources[0]!.path)).toEqual(['log-sink']);
      expect(groups.shared.serverNames).toEqual(['log-sink']);
      expect(groups.droppedServers).toContain('browse-tool');
      expect(fs.readFileSync(upstreamConfig, 'utf8')).toContain('browse-tool');
    });

    it('uses distinct staged paths for simultaneous sessions with different allowlists', async () => {
      rootConfig();
      fs.writeFileSync(
        path.join(repoRoot, 'mcp-config.yaml'),
        'mcpServers:\n  log-sink:\n    command: log-sink\n  browse-tool:\n    command: browse-tool\n',
      );

      const logs = await buildMcpConfigGroups(
        { repoRoot, stagingDirectory, allowlist: { proxy: ['log-sink'] } },
        path,
        hostFs,
      );
      const browser = await buildMcpConfigGroups(
        { repoRoot, stagingDirectory, allowlist: { proxy: ['browse-tool'] } },
        path,
        hostFs,
      );

      expect(logs.shared.configSources[0]?.path).not.toBe(browser.shared.configSources[0]?.path);
      expect(readServers(logs.shared.configSources[0]!.path)).toEqual(['log-sink']);
      expect(readServers(browser.shared.configSources[0]!.path)).toEqual(['browse-tool']);
    });

    it('keeps every enabled upstream when the allowlist is empty', async () => {
      rootConfig();
      fs.writeFileSync(
        path.join(repoRoot, 'mcp-config.yaml'),
        'mcpServers:\n  log-sink:\n    command: log-sink\n  disabled-server:\n    command: disabled\n    disabled: true\n',
      );

      const groups = await buildMcpConfigGroups({ repoRoot, stagingDirectory, allowlist: { proxy: [] } }, path, hostFs);

      expect(groups.shared.configSources.map((source) => source.path)).toEqual([
        path.join(repoRoot, 'mcp-config.yaml'),
      ]);
      expect(groups.shared.serverNames).toEqual(['log-sink']);
    });
  });

  it('reports no session layers when the repository has no .mcp.json', async () => {
    const groups = await buildMcpConfigGroups({ repoRoot, stagingDirectory }, path, hostFs);

    expect(groups.sessionLocal.configSources).toEqual([]);
    expect(groups.shared.configSources).toEqual([]);
  });

  it('skips a layer that is not valid JSON rather than failing the session', async () => {
    rootConfig();
    const broken = path.join(repoRoot, 'plugins', 'broken', '.mcp.json');
    fs.mkdirSync(path.dirname(broken), { recursive: true });
    fs.writeFileSync(broken, '{ not json');

    const groups = await buildMcpConfigGroups(
      { repoRoot, stagingDirectory, pluginConfigPaths: [broken] },
      path,
      hostFs,
    );

    expect(groups.sessionLocal.configSources).toHaveLength(1);
  });
});
