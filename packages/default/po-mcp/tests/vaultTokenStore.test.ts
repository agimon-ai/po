import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';

import type { PoMcpProjection } from '@agimon-ai/po-core/mcpProjection';
import { type AuthEntry, McpHttpPool, MemoryTokenStore, type TokenStore } from '@agimon-ai/po-mcp-proxy';
import { createNodeProxyHost } from '@agimon-ai/po-mcp-proxy/cli';
import { type McpVault, VaultError } from '@agimon-ai/po-vault';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { buildMcpConfigGroups } from '../src/services/configSources';
import { createMcpHubApi } from '../src/services/mcpHubApi';
import { McpRuntimeOwner, type McpRuntimeOptions } from '../src/services/mcpRuntime';
import { repositoryMcpScope, scopeDigest, USER_MCP_SCOPE } from '../src/services/mcpScope';
import { McpSession } from '../src/services/mcpSession';
import { createMcpSelection } from '../src/services/mcpSession/selection';
import { McpSettingsManager, VAULT_UNAVAILABLE } from '../src/services/mcpSettingsManager';
import { mcpSessionConfigFromProjection } from '../src/services/projection';
import { mcpOAuthVaultKey, VaultTokenStore } from '../src/services/vaultTokenStore';
import { routes } from '../src/types/apiRoutes';
import { configFiles, hostFs, path, proxyHost } from './hostPath';
import { createMcpVault } from './mcpVault';

const REPOSITORY_ID = `repo-${'c'.repeat(24)}`;
const PLUGIN_SOURCE_ID = 'plugin:example-plugin';
const temporaryDirectories: string[] = [];

function temporaryDirectory(prefix = 'po-mcp-vault-'): string {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  temporaryDirectories.push(directory);
  return directory;
}

function entry(accessToken: string, generation?: number): AuthEntry {
  return {
    serverUrl: 'https://mcp.example.test/mcp',
    tokens: {
      issuer: 'https://issuer.test',
      access_token: accessToken,
      token_type: 'Bearer',
      refresh_token: `${accessToken}-refresh`,
    },
    ...(generation === undefined ? {} : { generation }),
  };
}

async function publish(store: TokenStore, name: string, value: AuthEntry) {
  const login = await store.beginLogin!(name, value.serverUrl!);
  await login.write(name, value);
  await login.commit();
}

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', args, {
    cwd,
    stdio: 'ignore',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'po',
      GIT_AUTHOR_EMAIL: 'po@example.test',
      GIT_COMMITTER_NAME: 'po',
      GIT_COMMITTER_EMAIL: 'po@example.test',
    },
  });
}

function nativeSource(
  directory: string,
  file: string,
  owner: 'user' | 'repository' | 'plugin',
  sourceId: string,
  servers: Record<string, unknown>,
): PoMcpProjection['sources'][number] {
  const configPath = path.join(directory, file);
  const content = JSON.stringify({ mcpServers: servers });
  fs.writeFileSync(configPath, content);
  return {
    sourceId,
    owner,
    format: 'native',
    configPath,
    contentDigest: createHash('sha256').update(content).digest('hex'),
  };
}

/** One projection with the same three layers the hub and the session both read. */
function projection(repositoryRoot: string): PoMcpProjection {
  const home = temporaryDirectory('po-mcp-home-');
  const plugin = temporaryDirectory('po-mcp-plugin-');
  return {
    version: 1,
    enabled: true,
    fingerprint: 'projection-fingerprint',
    repoRoot: repositoryRoot,
    stagingDirectory: path.join(repositoryRoot, '.staging'),
    sources: [
      nativeSource(home, 'mcp.json', 'user', 'user:mcp.json', { personal: { url: 'https://personal.test/mcp' } }),
      nativeSource(plugin, '.mcp.json', 'plugin', PLUGIN_SOURCE_ID, { bundled: { url: 'https://bundled.test/mcp' } }),
      nativeSource(repositoryRoot, '.mcp.json', 'repository', 'repository:.mcp.json', {
        github: { url: 'https://github.test/mcp' },
      }),
    ],
  };
}

/** Starts a session against a stubbed runtime and returns the store it chose. */
async function sessionTokenStore(
  config: Awaited<ReturnType<typeof mcpSessionConfigFromProjection>>,
  vault?: () => McpVault | undefined,
): Promise<{ session: McpSession; tokenStore: TokenStore }> {
  const started: McpRuntimeOptions[] = [];
  vi.spyOn(McpRuntimeOwner.prototype, 'start').mockImplementation(async (options) => {
    started.push(options);
    return undefined;
  });
  const session = new McpSession({ fs: hostFs, path, proxyHost, environment: {}, ...(vault ? { vault } : {}) });
  await session.install(config);
  await session.start();
  expect(started).toHaveLength(1);
  return { session, tokenStore: started[0]!.tokenStore };
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const directory of temporaryDirectories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

describe('VaultTokenStore', () => {
  it('isolates OAuth from secrets and private credentials even when keys coincide', async () => {
    const vault = createMcpVault();
    const key = mcpOAuthVaultKey(USER_MCP_SCOPE, 'docs');
    await vault.secrets.put(key, { value: 'secret' });
    await vault.privateConnections.put(key, { value: 'private' });
    const store = new VaultTokenStore(vault, { docs: USER_MCP_SCOPE });
    await publish(store, 'docs', entry('oauth'));
    await store.remove('docs', entry('one').serverUrl!, (await store.preview('docs', entry('one').serverUrl!))!);
    expect((await vault.secrets.get(key))?.value).toEqual({ value: 'secret' });
    expect((await vault.privateConnections.get(key))?.value).toEqual({ value: 'private' });
  });

  it('reads, writes and clears AuthEntry under mcp.oauth with a scope-qualified key', async () => {
    const vault = createMcpVault();
    const store = new VaultTokenStore(vault, { 'my server': 'repository:abc' });

    await publish(store, 'my server', entry('one'));

    expect(mcpOAuthVaultKey('repository:abc', 'my server')).toBe('repository:abc/my%20server');
    expect((await vault.resolve('repository:abc/my%20server'))?.record.value).toEqual(entry('one'));
    await expect(store.read('my server')).resolves.toEqual(entry('one'));
    await store.remove(
      'my server',
      entry('one').serverUrl!,
      (await store.preview('my server', entry('one').serverUrl!))!,
    );
    await expect(store.read('my server')).resolves.toBeUndefined();
    expect(await vault.resolve('repository:abc/my%20server')).toBeUndefined();
  });

  it('reads back generation 7 as 7 and drops undefined fields the vault refuses', async () => {
    const store = new VaultTokenStore(createMcpVault(), { api: USER_MCP_SCOPE });

    await publish(store, 'api', { ...entry('seven', 7), codeVerifier: undefined });

    const read = await store.read('api');
    expect(read?.generation).toBe(7);
    expect(read && 'codeVerifier' in read).toBe(false);
  });

  it('gives one server name three keys in three scopes', async () => {
    const vault = createMcpVault();
    const scopes = [USER_MCP_SCOPE, `repository:${'a'.repeat(32)}`, PLUGIN_SOURCE_ID];

    for (const [index, scope] of scopes.entries()) {
      await publish(new VaultTokenStore(vault, { github: scope }), 'github', entry(`token-${index}`));
    }

    for (const [index, scope] of scopes.entries()) {
      expect((await vault.resolve(mcpOAuthVaultKey(scope, 'github')))?.record.value).toEqual(entry(`token-${index}`));
      await expect(new VaultTokenStore(vault, { github: scope }).read('github')).resolves.toEqual(
        entry(`token-${index}`),
      );
    }
  });

  it('keeps a server with no scope in memory and never touches the vault for it', async () => {
    const vault = createMcpVault();
    const stageLogin = vi.spyOn(vault, 'stageLogin');
    const store = new VaultTokenStore(vault, {});

    await store.write('session-only', entry('memory'));

    await expect(store.read('session-only')).resolves.toEqual(entry('memory'));
    expect(stageLogin).not.toHaveBeenCalled();
    expect((store as TokenStore).isEphemeral).toBeUndefined();
  });

  it('reports degraded only when the vault key lives in a file', () => {
    const vault = createMcpVault();
    const store = new VaultTokenStore(vault, {});
    expect(store.isDegraded).toBe(false);
    vi.spyOn(vault, 'status').mockReturnValue({ backend: 'file' });
    expect(store.isDegraded).toBe(true);
  });
});

describe('MCP credential scopes', () => {
  it('shares a repository scope across worktrees and separates clones', async () => {
    const main = temporaryDirectory('po-mcp-main-');
    git(main, 'init', '-q');
    git(main, 'commit', '-q', '--allow-empty', '-m', 'init');
    const worktree = path.join(temporaryDirectory('po-mcp-worktrees-'), 'feature');
    git(main, 'worktree', 'add', '-q', worktree);
    const clone = path.join(temporaryDirectory('po-mcp-clones-'), 'clone');
    git(main, 'clone', '-q', main, clone);

    const mainScope = await repositoryMcpScope(main, path, configFiles);
    expect(mainScope).toBe(`repository:${scopeDigest(path.join(main, '.git'))}`);
    await expect(repositoryMcpScope(worktree, path, configFiles)).resolves.toBe(mainScope);
    await expect(repositoryMcpScope(clone, path, configFiles)).resolves.not.toBe(mainScope);
  });

  it('keys a folder outside git by its real path', async () => {
    const folder = temporaryDirectory();
    const link = path.join(temporaryDirectory(), 'link');
    fs.symlinkSync(folder, link);

    await expect(repositoryMcpScope(link, path, configFiles)).resolves.toBe(`repository:${scopeDigest(folder)}`);
  });

  it('assigns user, repository and plugin scopes and a hashed path to legacy plugin layers', async () => {
    const repositoryRoot = temporaryDirectory();
    const groups = await buildMcpConfigGroups(
      await mcpSessionConfigFromProjection(projection(repositoryRoot), undefined, undefined, path),
      path,
      hostFs,
    );
    const repositoryScope = await repositoryMcpScope(repositoryRoot, path, configFiles);

    expect(groups.serverScopes).toEqual({
      personal: USER_MCP_SCOPE,
      bundled: PLUGIN_SOURCE_ID,
      github: repositoryScope,
    });

    const legacyPlugin = path.join(repositoryRoot, 'plugin.mcp.json');
    fs.writeFileSync(legacyPlugin, JSON.stringify({ mcpServers: { legacy: { url: 'https://legacy.test/mcp' } } }));
    const legacy = await buildMcpConfigGroups(
      {
        repoRoot: repositoryRoot,
        stagingDirectory: path.join(repositoryRoot, '.staging'),
        pluginConfigPaths: ['plugin.mcp.json'],
      },
      path,
      hostFs,
    );
    expect(legacy.serverScopes).toEqual({
      github: repositoryScope,
      legacy: `plugin:${scopeDigest(legacyPlugin)}`,
    });
  });

  it('shares an authenticated stateless client from Settings with two lazy sessions', async () => {
    const root = temporaryDirectory();
    const synced = projection(root);
    const config = await mcpSessionConfigFromProjection(synced, undefined, undefined, path);
    const vault = createMcpVault();
    const proxyHost = createNodeProxyHost();
    const pool = new McpHttpPool(undefined, proxyHost);
    const settings = new McpSettingsManager({ fs: hostFs, path, pool, proxyHost, vault: () => vault });
    const sessions = [0, 1].map(
      () =>
        new McpSession({
          fs: hostFs,
          path,
          environment: {},
          pool,
          proxyHost,
          vault: () => vault,
          selection: { ...createMcpSelection(), environmentId: () => 'default' },
        }),
    );
    const methods: string[] = [];
    await publish(new VaultTokenStore(vault, { personal: USER_MCP_SCOPE }), 'personal', {
      ...entry('synthetic'),
      serverUrl: 'https://personal.test/mcp',
    });
    vi.stubGlobal('fetch', async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const request = new Request(input, init);
      if (request.method !== 'POST') return new Response(null, { status: 405 });
      const { id, method } = (await request.json()) as { id?: number; method: string };
      if (new URL(request.url).hostname === 'personal.test') {
        if (request.headers.get('authorization') !== 'Bearer synthetic') throw new Error('Missing grant');
        methods.push(method);
      }
      if (id === undefined) return new Response(null, { status: 202 });
      const result =
        method === 'initialize'
          ? { protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'demo', version: '1' } }
          : { tools: [{ name: 'ping', inputSchema: { type: 'object' } }] };
      return Response.json({ jsonrpc: '2.0', id, result });
    });
    try {
      for (const session of sessions) {
        await session.install(config);
        await session.start();
      }
      expect(methods).toEqual([]);
      await settings.discover(
        REPOSITORY_ID,
        root,
        { fresh: true, reasons: [], mcpProjection: synced },
        { userConfigPath: synced.sources[0]!.configPath, pluginSources: [], diagnostics: [] },
      );
      expect(methods).toContain('initialize');
      for (const session of sessions) {
        await session.discoverServer('personal');
        expect(session.getSnapshot().servers.find((s) => s.name === 'personal')?.tools).toEqual(['personal_ping']);
        await session.dispose();
      }
      expect(methods.filter((m) => m === 'initialize')).toHaveLength(1);
    } finally {
      await Promise.all(sessions.map((session) => session.dispose()));
      await settings.dispose();
      await pool.dispose();
      vi.unstubAllGlobals();
    }
  });

  it('gives the hub the same credential the session saved (golden)', async () => {
    const repositoryRoot = temporaryDirectory();
    const synced = projection(repositoryRoot);
    const vault = createMcpVault();
    const { session, tokenStore } = await sessionTokenStore(
      await mcpSessionConfigFromProjection(synced, undefined, undefined, path),
      () => vault,
    );
    expect(tokenStore).toBeInstanceOf(VaultTokenStore);
    const grant = (name: string) => ({ ...entry(name), serverUrl: 'https://' + name + '.test/mcp' });
    for (const name of ['personal', 'bundled', 'github']) await publish(tokenStore, name, grant(name));
    await session.dispose();

    const repositoryScope = await repositoryMcpScope(repositoryRoot, path, configFiles);
    expect((await vault.resolve(`user/personal`))?.record.value).toEqual(grant('personal'));
    expect((await vault.resolve(`${PLUGIN_SOURCE_ID}/bundled`))?.record.value).toEqual(grant('bundled'));
    expect((await vault.resolve(`${repositoryScope}/github`))?.record.value).toEqual(grant('github'));

    const manager = new McpSettingsManager({ fs: hostFs, path, proxyHost, vault: () => vault });
    const userSource = synced.sources.find((source) => source.owner === 'user')!;
    const catalog = await manager.readCatalog(
      REPOSITORY_ID,
      repositoryRoot,
      { fresh: true, reasons: [], mcpProjection: synced },
      // The hub reads the person's own config live, as mcpHubApi passes it.
      { userConfigPath: userSource.configPath, pluginSources: [], diagnostics: [] },
    );
    await manager.dispose();
    expect(Object.fromEntries(catalog.servers.map((server) => [server.name, server.credentialPresent]))).toEqual({
      bundled: true,
      github: true,
      personal: true,
    });
  });

  it('keeps sign-ins in memory with a diagnostic when no vault is bound, so nothing reaches ~/.mcp-proxy', async () => {
    const repositoryRoot = temporaryDirectory();
    const { session, tokenStore } = await sessionTokenStore(
      await mcpSessionConfigFromProjection(projection(repositoryRoot), undefined, undefined, path),
    );

    expect(tokenStore).toBeInstanceOf(MemoryTokenStore);
    await tokenStore.write('github', entry('memory'));
    expect(session.getDiagnostics().some((diagnostic) => diagnostic.includes('vault is not available'))).toBe(true);
    await session.dispose();
  });

  it('reports no credential and refuses authorization with 503 wording when the hub has no vault', async () => {
    const repositoryRoot = temporaryDirectory();
    const sync = { fresh: true, reasons: [], mcpProjection: projection(repositoryRoot) };
    const manager = new McpSettingsManager({ fs: hostFs, path, proxyHost, vault: () => undefined });

    const catalog = await manager.readCatalog(REPOSITORY_ID, repositoryRoot, sync);
    expect(catalog.servers.every((server) => !server.credentialPresent)).toBe(true);
    await expect(manager.authorize(REPOSITORY_ID, repositoryRoot, sync, 'github')).rejects.toThrow(
      "Po's vault is unavailable",
    );
    // The refused flow released its reservation.
    await expect(manager.authorize(REPOSITORY_ID, repositoryRoot, sync, 'github')).rejects.toThrow(
      "Po's vault is unavailable",
    );
    await manager.dispose();
  });

  it.each([
    ['a missing vault', new Error(VAULT_UNAVAILABLE)],
    ['a vault error', new VaultError({ code: 'unavailable' })],
  ])('answers 503 for %s', async (_label, failure) => {
    vi.spyOn(McpSettingsManager.prototype, 'authorize').mockRejectedValue(failure);
    vi.spyOn(McpSettingsManager.prototype, 'dispose').mockResolvedValue();
    const handler = createMcpHubApi({ fs: () => hostFs, path, proxyHost, vault: () => undefined }).start({
      scope: 'host',
      onNotice: () => undefined,
      resolveRepository: () => temporaryDirectory(),
      readRepositorySync: () => ({ fresh: true, reasons: [] }),
    });

    const response = await handler.fetch(
      new Request(`http://po.test${routes.authorize.path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ repositoryId: REPOSITORY_ID, serverName: 'github' }),
      }),
    );

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({ error: VAULT_UNAVAILABLE });
    handler.close();
  });
});
