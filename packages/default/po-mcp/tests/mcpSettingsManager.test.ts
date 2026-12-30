import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';

import type { TokenStore } from '@agimon-ai/po-mcp-proxy';
import { Effect } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parse as parseYaml } from 'yaml';

import { McpPluginOwnerChanged } from '../src/dataTypes/mcpSettingsErrors';
import { createMcpHubApi } from '../src/services/mcpHubApi';
import { McpRuntimeOwner } from '../src/services/mcpRuntime';
import { repositoryMcpScope } from '../src/services/mcpScope';
import { mcpServerRevision, parseMcpServerAddition } from '../src/services/mcpServerConfig';
import { McpSettingsManager } from '../src/services/mcpSettingsManager';
import { configFiles, hostFs, hostRuntime, path, proxyHost } from './hostPath';
import { createMcpVault } from './mcpVault';

const mcpHubApi = createMcpHubApi({ path, vault: () => undefined });

const temporaryDirectories: string[] = [];
const REPOSITORY_ID = `repo-${'a'.repeat(24)}`;

function temporaryDirectory(prefix: string): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temporaryDirectories.push(directory);
  return directory;
}

const tokenStore: TokenStore = {
  async read() {
    return undefined;
  },
  async write() {},
  async clear() {},
};

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  for (const directory of temporaryDirectories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

describe('McpSettingsManager', () => {
  it('reads an unsynced repository without starting a runtime or exposing its path', async () => {
    const repositoryRoot = temporaryDirectory('po-mcp-repository-');
    const manager = new McpSettingsManager({ fs: hostFs, hostRuntime, proxyHost, path, tokenStore });

    const catalog = await manager.readCatalog(REPOSITORY_ID, repositoryRoot, undefined);

    expect(catalog).toEqual({
      repositoryId: REPOSITORY_ID,
      sync: { fresh: false, reasons: ['never-synced'] },
      servers: [],
      droppedServers: [],
      diagnostics: [],
      // Adding to the workspace .mcp.json does not wait for a sync.
      targets: [{ kind: 'repository' }],
    });
    expect(JSON.stringify(catalog)).not.toContain(repositoryRoot);
    await manager.dispose();
  });

  it.each(['discover', 'authorize'] as const)(
    'reserves the repository before %s preparation yields',
    async (operation) => {
      const repositoryRoot = temporaryDirectory('po-mcp-repository-');
      const manager = new McpSettingsManager({ fs: hostFs, hostRuntime, proxyHost, path, tokenStore });
      const start = () =>
        operation === 'discover'
          ? manager.discover(REPOSITORY_ID, repositoryRoot, undefined)
          : manager.authorize(REPOSITORY_ID, repositoryRoot, undefined, 'example');

      const first = expect(start()).rejects.toThrow('Sync this repository');
      await expect(start()).rejects.toThrow('MCP management is already active');
      await first;
      // A failed preparation must release the reservation for another attempt.
      await expect(start()).rejects.toThrow('Sync this repository');
      await manager.dispose();
    },
  );

  it('refuses executable discovery until the repository has a fresh sync projection', async () => {
    const manager = new McpSettingsManager({ fs: hostFs, hostRuntime, proxyHost, path, tokenStore });

    await expect(
      manager.discover(REPOSITORY_ID, temporaryDirectory('po-mcp-repository-'), {
        fresh: false,
        reasons: ['never-synced'],
      }),
    ).rejects.toThrow('Sync this repository before discovering MCP capabilities.');
    await manager.dispose();
  });
});

describe('saved MCP mutations', () => {
  const remote = {
    type: 'http' as const,
    url: 'https://example.test/mcp',
    headers: { Authorization: '${vault:token}' },
  };

  it('adds to a missing config privately, lists management facts, and refuses duplicate or broken saves', async () => {
    const root = temporaryDirectory('po-mcp-add-');
    const file = path.join(root, 'private', 'mcp.json');
    const manager = new McpSettingsManager({ fs: hostFs, hostRuntime, proxyHost, path });
    const remoteAddition = parseMcpServerAddition('remote', remote, false);
    const localAddition = parseMcpServerAddition('local', { command: 'server' }, true);
    if (!remoteAddition.ok || !localAddition.ok) throw new Error('Invalid fixture');
    try {
      expect(await manager.listServers(file, 'personal')).toEqual({ ok: true, value: [] });
      expect(await manager.addServer(file, 'personal', remoteAddition.value)).toEqual({ ok: true, value: undefined });
      expect(fs.statSync(file).mode & 0o777).toBe(0o600);
      expect(fs.statSync(path.dirname(file)).mode & 0o777).toBe(0o700);
      expect((await manager.addServer(file, 'personal', localAddition.value)).ok).toBe(true);
      const listed = await manager.listServers(file, 'personal');
      expect(listed).toMatchObject({
        ok: true,
        value: expect.arrayContaining([
          expect.objectContaining({
            name: 'remote',
            management: expect.objectContaining({ owner: 'host', canEdit: true, canRemove: true }),
          }),
          expect.objectContaining({
            name: 'local',
            management: expect.objectContaining({ kind: 'local', canEdit: true }),
          }),
        ]),
      });
      const before = fs.readFileSync(file, 'utf8');
      expect((await manager.addServer(file, 'personal', remoteAddition.value)).ok).toBe(false);
      expect(fs.readFileSync(file, 'utf8')).toBe(before);
      fs.writeFileSync(file, '{broken');
      expect(await manager.listServers(file, 'personal')).toMatchObject({ ok: false, status: 409 });
      expect(await manager.addServer(file, 'personal', remoteAddition.value)).toMatchObject({ ok: false, status: 409 });
      fs.rmSync(file);
      await expect(
        manager.addServer(file, 'personal', remoteAddition.value, {
          scope: 'host',
          writes: [{ name: 'TOKEN', value: 'private', boundTo: { origin: 'https://example.test' } }],
        }),
      ).rejects.toThrow('vault is unavailable');
      // A rejected write does not poison the serialized queue.
      expect((await manager.addServer(file, 'personal', remoteAddition.value)).ok).toBe(true);
    } finally {
      await manager.dispose();
    }
  });

  it('serializes competing edits, preserving unrelated keys, credentials and permissions', async () => {
    const root = temporaryDirectory('po-mcp-edit-');
    const file = path.join(root, 'mcp.json');
    fs.writeFileSync(file, JSON.stringify({ note: 1, mcpServers: { example: remote, other: remote } }), {
      mode: 0o640,
    });
    const manager = new McpSettingsManager({ fs: hostFs, hostRuntime, proxyHost, path, tokenStore });
    const addition = parseMcpServerAddition('example', { ...remote, headers: { Extra: 'new' } }, false);
    expect(addition.ok).toBe(true);
    if (!addition.ok) throw new Error(addition.error);
    const results = await Promise.all(
      [1, 2].map(() =>
        manager.mutateServer(file, 'personal', 'example', mcpServerRevision(remote), 'host', undefined, addition.value),
      ),
    );
    expect(results.map((result) => result.ok)).toEqual([true, false]);
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({
      note: 1,
      mcpServers: { example: { ...remote, headers: { ...remote.headers, Extra: 'new' } }, other: remote },
    });
    expect(fs.statSync(file).mode & 0o777).toBe(0o640);
    await manager.dispose();
  });

  it.each(['{ broken', '[]', '{"mcpServers":[]}', '{"mcpServers":{"example":null}}'])(
    'refuses malformed documents without changing bytes: %s',
    async (text) => {
      const root = temporaryDirectory('po-mcp-edit-');
      const file = path.join(root, 'mcp.json');
      fs.writeFileSync(file, text);
      const manager = new McpSettingsManager({ fs: hostFs, hostRuntime, proxyHost, path, tokenStore });
      expect((await manager.mutateServer(file, 'personal', 'example', mcpServerRevision(remote), 'host')).ok).toBe(
        false,
      );
      expect(fs.readFileSync(file, 'utf8')).toBe(text);
      await manager.dispose();
    },
  );

  it('preserves omitted local arguments, refuses explicit identity changes and requires renewed trust', async () => {
    const root = temporaryDirectory('po-mcp-edit-');
    const file = path.join(root, 'mcp.json');
    const local = { command: 'server', args: ['--secret', 'private'], env: { TOKEN: '${vault:token}' } };
    fs.writeFileSync(file, JSON.stringify({ mcpServers: { example: local } }));
    const manager = new McpSettingsManager({ fs: hostFs, hostRuntime, proxyHost, path, tokenStore });
    expect(parseMcpServerAddition('example', { command: 'server' }, false).ok).toBe(false);
    const parsed = parseMcpServerAddition('example', { command: 'server', env: { EXTRA: 'new' } }, true);
    if (!parsed.ok) throw new Error(parsed.error);
    expect(
      (
        await manager.mutateServer(
          file,
          'personal',
          'example',
          mcpServerRevision(local),
          'host',
          undefined,
          parsed.value,
        )
      ).ok,
    ).toBe(false);
    expect(
      (
        await manager.mutateServer(
          file,
          'personal',
          'example',
          mcpServerRevision(local),
          'host',
          undefined,
          parsed.value,
          true,
        )
      ).ok,
    ).toBe(true);
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).mcpServers.example).toEqual({
      ...local,
      env: { ...local.env, EXTRA: 'new' },
    });
    await manager.dispose();
  });

  it.each(['plugin', 'repository'] as const)('does not mutate a %s winner at a non-owning path', async (owner) => {
    const root = temporaryDirectory('po-mcp-edit-');
    const file = path.join(root, '.mcp.json');
    const projected = path.join(root, 'projected.json');
    const savedName = owner === 'plugin' ? 'other' : 'example';
    fs.writeFileSync(file, JSON.stringify({ mcpServers: { [savedName]: remote } }));
    fs.writeFileSync(projected, JSON.stringify({ mcpServers: { example: remote } }));
    const sync = {
      fresh: true,
      reasons: [],
      mcpProjection: {
        version: 1 as const,
        enabled: true,
        fingerprint: 'test',
        repoRoot: root,
        stagingDirectory: path.join(root, '.staging'),
        sources: [
          {
            sourceId: 'source',
            owner,
            format: 'native' as const,
            configPath: projected,
            contentDigest: createHash('sha256').update(fs.readFileSync(projected)).digest('hex'),
          },
        ],
      },
    };
    const manager = new McpSettingsManager({ fs: hostFs, hostRuntime, proxyHost, path, tokenStore });
    const catalog = await manager.readCatalog(REPOSITORY_ID, root, sync);
    // A plugin the repository's live plugins do not name is never writable, whatever its path.
    expect(catalog.servers.find((server) => server.name === 'example')?.management).toEqual({
      owner: 'read-only',
      ...(owner === 'plugin'
        ? {
            source: { kind: 'plugin', pluginId: 'source', pluginName: 'plugin' },
            readOnlyReason: "That plugin is not one of this workspace's plugins.",
          }
        : { source: { kind: 'repository' } }),
      canEdit: false,
      canRemove: false,
    });
    expect(
      (
        await manager.mutateServer(file, 'repository', 'example', mcpServerRevision(remote), 'repository', {
          id: REPOSITORY_ID,
          root,
          sync,
        })
      ).ok,
    ).toBe(false);
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).mcpServers[savedName]).toEqual(remote);
    await manager.dispose();
  });

  it('rechecks winning ownership, exposes a shadowed personal definition, and leaves upstream read-only', async () => {
    const root = temporaryDirectory('po-mcp-edit-');
    const file = path.join(root, '.mcp.json');
    const personal = path.join(root, 'personal.json');
    fs.writeFileSync(file, JSON.stringify({ mcpServers: { example: remote } }));
    fs.writeFileSync(
      personal,
      JSON.stringify({ mcpServers: { example: { ...remote, url: 'https://personal.test/mcp' } } }),
    );
    const sync = {
      fresh: true,
      reasons: [],
      mcpProjection: {
        version: 1 as const,
        enabled: true,
        fingerprint: 'test',
        repoRoot: root,
        stagingDirectory: path.join(root, '.staging'),
        sources: [
          {
            sourceId: 'repo',
            owner: 'repository' as const,
            format: 'native' as const,
            configPath: file,
            contentDigest: createHash('sha256').update(fs.readFileSync(file)).digest('hex'),
          },
        ],
      },
    };
    const live = { userConfigPath: personal, pluginSources: [], diagnostics: [] };
    const manager = new McpSettingsManager({ fs: hostFs, hostRuntime, proxyHost, path, tokenStore });
    const repository = { id: REPOSITORY_ID, root, sync, live };
    const catalog = await manager.readCatalog(REPOSITORY_ID, root, sync, live);
    expect(catalog.servers[0]?.management).toMatchObject({
      owner: 'repository',
      source: { kind: 'repository' },
      canRemove: true,
    });
    // A personal revision cannot remove a repository winner, even with the right saved personal file.
    const personalEntry = JSON.parse(fs.readFileSync(personal, 'utf8')).mcpServers.example;
    expect(
      (
        await manager.mutateServer(
          personal,
          'personal',
          'example',
          mcpServerRevision(personalEntry),
          'host',
          repository,
        )
      ).ok,
    ).toBe(false);
    expect(
      await manager.mutateServer(file, 'repository', 'example', mcpServerRevision(remote), 'repository', repository),
    ).toEqual({ ok: true, value: 'present' });
    const exposed = await manager.readCatalog(REPOSITORY_ID, root, sync, live);
    expect(exposed.servers[0]?.management).toMatchObject({
      owner: 'host',
      source: { kind: 'host' },
      canRemove: true,
    });
    expect(JSON.parse(fs.readFileSync(personal, 'utf8')).mcpServers.example).toEqual(personalEntry);
    // Upstream is later than the writable repository and shares its credential scope, but is not writable.
    fs.writeFileSync(file, JSON.stringify({ mcpServers: { example: remote } }));
    fs.writeFileSync(
      path.join(root, 'mcp-config.yaml'),
      'mcpServers:\n  example:\n    url: https://upstream.test/mcp\n',
    );
    const upstream = await manager.readCatalog(REPOSITORY_ID, root, sync, live);
    expect(upstream.servers[0]?.management).toEqual({
      owner: 'read-only',
      source: { kind: 'upstream' },
      readOnlyReason: 'Listed in mcp-config.yaml, which the MCP proxy reads.',
      canEdit: false,
      canRemove: false,
    });
    expect(
      (await manager.mutateServer(file, 'repository', 'example', mcpServerRevision(remote), 'repository', repository))
        .ok,
    ).toBe(false);
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).mcpServers.example).toEqual(remote);
    await manager.dispose();
  });
});

describe('mcpHubApi', () => {
  it('accepts host-issued repository ids and rejects repositories the hub has not admitted', async () => {
    const handler = mcpHubApi.start({
      scope: 'host',
      resolveRepository: () => undefined,
      onNotice: () => undefined,
    });

    const response = await handler.fetch(
      new Request(`http://po.test/repository?repositoryId=${encodeURIComponent(REPOSITORY_ID)}`),
    );

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual({ error: 'That repository is not available to this hub.' });
    handler.close();
  });

  it('rejects malformed repository ids before resolution', async () => {
    let resolved = false;
    const handler = mcpHubApi.start({
      scope: 'host',
      resolveRepository: () => {
        resolved = true;
        return '/private/path';
      },
      onNotice: () => undefined,
    });

    const response = await handler.fetch(new Request('http://po.test/repository?repositoryId=/private/path'));

    expect(response.status).toBe(400);
    expect(resolved).toBe(false);
    handler.close();
  });
});

describe('settings authorization lifecycle', () => {
  function repository() {
    const root = temporaryDirectory('po-mcp-auth-');
    const file = path.join(root, '.mcp.json');
    fs.writeFileSync(file, JSON.stringify({ mcpServers: { example: { url: 'https://example.test/mcp' } } }));
    return {
      root,
      sync: {
        fresh: true,
        reasons: [],
        mcpProjection: {
          version: 1 as const,
          enabled: true,
          fingerprint: 'test',
          repoRoot: root,
          stagingDirectory: path.join(root, '.staging'),
          sources: [
            {
              sourceId: 'repo',
              owner: 'repository' as const,
              format: 'native' as const,
              configPath: file,
              contentDigest: createHash('sha256').update(fs.readFileSync(file)).digest('hex'),
            },
          ],
        },
      },
    };
  }

  it('previews inherited and independent sign-ins and removes only the reviewed override', async () => {
    const { root, sync } = repository();
    const vault = createMcpVault();
    const key = (await repositoryMcpScope(root, path, configFiles)) + '/example';
    const save = async (id: string, subject: string) => {
      const login = await (await vault.forTarget(id)).stageLogin(key);
      const issuer = 'https://identity.example.test';
      await login.publish({
        serverUrl: 'https://example.test/mcp',
        tokens: { issuer, token_type: 'Bearer', access_token: 'never-show' },
        verifiedIdentity: { issuer, subject },
      });
    };
    await save('default', 'personal');
    const manager = new McpSettingsManager({ fs: hostFs, hostRuntime, proxyHost, path, vault: () => vault });
    const work = { environmentId: 'work', pluginSources: [], diagnostics: [] };
    const read = async () => (await manager.readCatalog(REPOSITORY_ID, root, sync, work)).servers[0]!.signIn!;
    const remove = (confirmation: string) =>
      manager.removeSignIn(REPOSITORY_ID, root, sync, 'example', confirmation, work);
    try {
      const inherited = await read();
      expect(inherited).toMatchObject({
        environmentId: 'work',
        grant: { environmentId: 'default', verifiedIdentity: { subject: 'personal' } },
      });
      expect(inherited.confirmation).toBeUndefined();
      const personal = (await manager.readCatalog(REPOSITORY_ID, root, sync)).servers[0]!.signIn!;
      await expect(remove(personal.confirmation!)).rejects.toThrow();
      await save('work', 'business');
      const override = await read();
      expect(override).toMatchObject({
        grant: { environmentId: 'work', verifiedIdentity: { subject: 'business' } },
        fallback: personal.grant,
      });
      expect(JSON.stringify(override)).not.toContain('never-show');
      await save('default', 'changed');
      await expect(remove(override.confirmation!)).rejects.toThrow();
      await remove((await read()).confirmation!);
      expect(await read()).toMatchObject({
        grant: { environmentId: 'default', verifiedIdentity: { subject: 'changed' } },
      });
      expect(await vault.resolve(key)).toBeDefined();
    } finally {
      await manager.dispose();
    }
  });

  it('excludes unrelated upstream servers from the authorization runtime', async () => {
    const { root, sync } = repository();
    fs.writeFileSync(
      path.join(root, 'mcp-config.yaml'),
      JSON.stringify({ mcpServers: { unrelated: { command: 'other' } } }),
    );
    const manager = new McpSettingsManager({ fs: hostFs, hostRuntime, proxyHost, path, tokenStore });
    const names: string[] = [];
    const start = vi.spyOn(McpRuntimeOwner.prototype, 'start').mockImplementation(async (options) => {
      for (const source of options.configSources) {
        const layer = parseYaml(fs.readFileSync(source.path, 'utf8')) as { mcpServers: Record<string, unknown> };
        names.push(...Object.keys(layer.mcpServers));
      }
      return undefined;
    });
    try {
      await manager.authorize(REPOSITORY_ID, root, sync, 'example');
      await vi.waitFor(() => expect(start).toHaveBeenCalledOnce());
      expect(names).toEqual(['example']);
    } finally {
      await manager.dispose();
    }
  });

  it('rejects a staged Work login if the server changes before callback', async () => {
    const { root, sync } = repository();
    const vault = createMcpVault();
    const manager = new McpSettingsManager({ fs: hostFs, hostRuntime, proxyHost, path, vault: () => vault });
    const key = (await repositoryMcpScope(root, path, configFiles)) + '/example';
    const entry = {
      serverUrl: 'https://example.test/mcp',
      tokens: { issuer: 'https://issuer.test', token_type: 'Bearer', access_token: 'old' },
    };
    await (await vault.stageLogin(key)).publish(entry);
    let release!: () => void;
    const wait = new Promise<void>((resolve) => {
      release = resolve;
    });
    const start = vi.spyOn(McpRuntimeOwner.prototype, 'start').mockImplementation(async () => {
      await wait;
      return undefined;
    });
    try {
      const flow = await manager.authorize(REPOSITORY_ID, root, sync, 'example', undefined, {
        environmentId: 'work',
        pluginSources: [],
        diagnostics: [],
      });
      expect(flow.environmentId).toBe('work');
      await vi.waitFor(() => expect(start).toHaveBeenCalledOnce());
      const store = start.mock.calls[0]![0].tokenStore;
      expect(await store.read('example')).toBeUndefined();
      const login = await store.beginLogin!('example', entry.serverUrl);
      await login.write('example', { ...entry, tokens: { ...entry.tokens, access_token: 'new' } });
      fs.writeFileSync(
        sync.mcpProjection.sources[0]!.configPath,
        JSON.stringify({ mcpServers: { example: { url: 'https://changed.test/mcp' } } }),
      );
      await expect(login.commit()).rejects.toThrow();
      expect((await (await vault.forTarget('work')).resolve(key))?.environmentId).toBe('default');
      expect((await vault.resolve(key))?.record.value).toEqual(entry);
    } finally {
      release();
      await manager.dispose();
    }
  });

  it('reports a sanitized cancellation if the mounted OAuth invocation rejects', async () => {
    const { root, sync } = repository();
    const invocation = {
      runExit: async (): Promise<never> => {
        throw new Error('secret-provider-detail');
      },
    };
    const manager = new McpSettingsManager({ fs: hostFs, hostRuntime, proxyHost, path, tokenStore, invocation });
    try {
      const flow = await manager.authorize(REPOSITORY_ID, root, sync, 'example');
      await vi.waitFor(() =>
        expect(manager.getAuthorization(flow.id, REPOSITORY_ID)).toMatchObject({
          status: 'cancelled',
          error: 'MCP authorization interrupted (unexpected error).',
        }),
      );
    } finally {
      await manager.dispose();
    }
  });

  it('cancels through the mounted invocation without letting a late disconnect reconnect or release a new reservation', async () => {
    const { root, sync } = repository();
    const invocation = { runExit: Effect.runPromiseExit };
    const runExit = vi.spyOn(invocation, 'runExit');
    const manager = new McpSettingsManager({ fs: hostFs, hostRuntime, proxyHost, path, tokenStore, invocation });
    let release!: () => void;
    const disconnected = new Promise<void>((resolve) => {
      release = resolve;
    });
    const ensureConnected = vi.fn();
    const disconnectServer = vi.fn(() => disconnected);
    const dispose = vi.spyOn(McpRuntimeOwner.prototype, 'dispose').mockResolvedValue();
    vi.spyOn(McpRuntimeOwner.prototype, 'start').mockResolvedValue({
      services: { clientManager: { disconnectServer, ensureConnected } },
    } as unknown as NonNullable<Awaited<ReturnType<McpRuntimeOwner['start']>>>);
    const start = () => manager.authorize(REPOSITORY_ID, root, sync, 'example');
    try {
      const flow = await start();
      await vi.waitFor(() => expect(disconnectServer).toHaveBeenCalledOnce());
      expect(runExit).toHaveBeenCalled();
      await Promise.all([
        manager.cancelAuthorization(flow.id, REPOSITORY_ID),
        manager.cancelAuthorization(flow.id, REPOSITORY_ID),
      ]);
      expect(dispose).toHaveBeenCalledOnce();
      disconnectServer.mockImplementation(() => new Promise<void>(() => {}));
      await start();
      release();
      await disconnected;
      expect(ensureConnected).not.toHaveBeenCalled();
      await expect(start()).rejects.toThrow('already active');
    } finally {
      release();
      await manager.dispose();
    }
    expect(dispose).toHaveBeenCalledTimes(2);
  });

  it('releases the repository even if owner cleanup fails and does not retry disposal on close', async () => {
    const { root, sync } = repository();
    const manager = new McpSettingsManager({ fs: hostFs, hostRuntime, proxyHost, path, tokenStore });
    vi.spyOn(McpRuntimeOwner.prototype, 'start').mockImplementation(async () => new Promise<never>(() => {}));
    const dispose = vi
      .spyOn(McpRuntimeOwner.prototype, 'dispose')
      .mockRejectedValueOnce(new Error('/private/token'))
      .mockResolvedValue();
    const flow = await manager.authorize(REPOSITORY_ID, root, sync, 'example');
    await expect(manager.cancelAuthorization(flow.id, REPOSITORY_ID)).rejects.toThrow(
      'MCP authorization cleanup failed.',
    );
    await expect(manager.authorize(REPOSITORY_ID, root, sync, 'example')).resolves.toMatchObject({
      status: 'starting',
    });
    await expect(manager.dispose()).rejects.toThrow('MCP authorization cleanup failed.');
    expect(dispose).toHaveBeenCalledTimes(2);
  });

  it('drains authorization preparation on close without starting a late runtime', async () => {
    const { root, sync } = repository();
    const manager = new McpSettingsManager({ fs: hostFs, hostRuntime, proxyHost, path, tokenStore });
    const start = vi.spyOn(McpRuntimeOwner.prototype, 'start').mockResolvedValue(undefined);
    const preparing = expect(manager.authorize(REPOSITORY_ID, root, sync, 'example')).rejects.toMatchObject({
      name: 'AbortError',
    });
    await manager.dispose();
    await preparing;
    expect(start).not.toHaveBeenCalled();
  });

  it('interrupts a stalled discovery and drops queued listings when the mount closes', async () => {
    const { root, sync } = repository();
    const file = sync.mcpProjection.sources[0]!.configPath;
    fs.writeFileSync(
      file,
      JSON.stringify({
        mcpServers: Object.fromEntries(
          Array.from({ length: 24 }, (_, i) => ['server' + i, { url: 'https://example.test/mcp' }]),
        ),
      }),
    );
    sync.mcpProjection.sources[0]!.contentDigest = createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    const manager = new McpSettingsManager({ fs: hostFs, hostRuntime, proxyHost, path, tokenStore });
    const ensureConnected = vi.fn(() => new Promise<never>(() => {}));
    const dispose = vi.spyOn(McpRuntimeOwner.prototype, 'dispose').mockResolvedValue();
    vi.spyOn(McpRuntimeOwner.prototype, 'start').mockResolvedValue({
      connectionsSettled: Promise.resolve(),
      services: { clientManager: { getServerState: () => 'connected', ensureConnected } },
    } as unknown as NonNullable<Awaited<ReturnType<McpRuntimeOwner['start']>>>);
    const discovery = expect(manager.discover(REPOSITORY_ID, root, sync)).rejects.toBeDefined();
    await vi.waitFor(() => expect(ensureConnected).toHaveBeenCalledTimes(8));
    await manager.dispose();
    await discovery;
    expect(ensureConnected).toHaveBeenCalledTimes(8);
    expect(dispose).toHaveBeenCalledOnce();
  });

  it.each(['cancel', 'expire', 'dispose'] as const)(
    'isolates a waiting flow and releases its reservation on %s',
    async (action) => {
      const { root, sync } = repository();
      let release!: () => void;
      vi.spyOn(McpRuntimeOwner.prototype, 'start').mockImplementation(async (options) => {
        options.onAuthorizationUrl?.(new URL('https://login.test/authorize'), 'other');
        options.onServerStateChange?.({ serverName: 'example', state: 'needs-auth' });
        options.onAuthorizationUrl?.(new URL('https://login.test/authorize'), 'example');
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        return undefined;
      });
      vi.useFakeTimers();
      const manager = new McpSettingsManager({
        fs: hostFs,
        hostRuntime,
        proxyHost,
        path,
        tokenStore,
        authorizationTimeoutMs: 1000,
      });
      try {
        const flow = await manager.authorize(REPOSITORY_ID, root, sync, 'example');
        expect(manager.getAuthorization(flow.id, 'another-repository')).toBeUndefined();
        expect(await manager.cancelAuthorization(flow.id, 'another-repository')).toBeUndefined();
        expect(manager.getAuthorization(flow.id, REPOSITORY_ID)).toMatchObject({
          status: 'waiting',
          authorizationUrl: 'https://login.test/authorize',
        });
        await expect(manager.authorize(REPOSITORY_ID, root, sync, 'example')).rejects.toThrow('already active');
        if (action === 'cancel') {
          expect(await manager.cancelAuthorization(flow.id, REPOSITORY_ID)).toMatchObject({ status: 'cancelled' });
          expect(await manager.cancelAuthorization(flow.id, REPOSITORY_ID)).toMatchObject({ status: 'cancelled' });
        } else if (action === 'expire') {
          await vi.advanceTimersByTimeAsync(1000);
          expect(manager.getAuthorization(flow.id, REPOSITORY_ID)?.status).toBe('expired');
        } else {
          await manager.dispose();
          expect(manager.getAuthorization(flow.id, REPOSITORY_ID)).toBeUndefined();
        }
        release();
        await vi.waitFor(() => expect(manager.getAuthorization(flow.id, REPOSITORY_ID)?.status).not.toBe('waiting'));
        if (action === 'cancel') {
          vi.useFakeTimers();
          vi.advanceTimersByTime(5 * 60_000 + 1);
          expect(manager.getAuthorization(flow.id, REPOSITORY_ID)).toBeUndefined();
        }
      } finally {
        release?.();
        await manager.dispose();
      }
    },
  );

  it.each(['invalid-url', 'failed-state', 'connected', 'throw'] as const)(
    'reports %s without exposing runtime errors',
    async (outcome) => {
      const { root, sync } = repository();
      vi.spyOn(McpRuntimeOwner.prototype, 'start').mockImplementation(async (options) => {
        if (outcome === 'throw') throw new Error('/private/credential');
        if (outcome === 'invalid-url') options.onAuthorizationUrl?.(new URL('file:///private/credential'), 'example');
        else
          options.onServerStateChange?.({
            serverName: 'example',
            state: outcome === 'connected' ? 'connected' : 'failed',
            error: '/private/credential',
          });
        return undefined;
      });
      const manager = new McpSettingsManager({ fs: hostFs, hostRuntime, proxyHost, path, tokenStore });
      try {
        const flow = await manager.authorize(REPOSITORY_ID, root, sync, 'example');
        await vi.waitFor(() =>
          expect(manager.getAuthorization(flow.id, REPOSITORY_ID)?.status).toBe(
            outcome === 'connected' ? 'completed' : 'failed',
          ),
        );
        if (outcome === 'throw')
          expect(manager.getAuthorization(flow.id, REPOSITORY_ID)?.error).toContain('Could not start');
        if (outcome === 'failed-state')
          expect(manager.getAuthorization(flow.id, REPOSITORY_ID)?.error).toContain('could not verify');
        expect(JSON.stringify(manager.getAuthorization(flow.id, REPOSITORY_ID))).not.toContain('/private/credential');
      } finally {
        await manager.dispose();
      }
    },
  );

  it('distinguishes unavailable credential checks from absent credentials without exposing store errors', async () => {
    const { root, sync } = repository();
    const manager = new McpSettingsManager({
      fs: hostFs,
      hostRuntime,
      proxyHost,
      path,
      tokenStore: {
        ...tokenStore,
        read: async () => {
          throw new Error('/private/credential');
        },
      },
    });
    try {
      const catalog = await manager.readCatalog(REPOSITORY_ID, root, sync);
      expect(catalog.diagnostics).toContain(
        'MCP credential check failed (unexpected error). Some credential statuses are unknown.',
      );
      expect(JSON.stringify(catalog)).not.toContain('/private/credential');
    } finally {
      await manager.dispose();
    }
  });

  it.each(['connected', 'listing-failed', 'needs-auth', 'no-runtime'] as const)(
    'discovers %s without leaking connection errors',
    async (outcome) => {
      const { root, sync } = repository();
      const ensureConnected = vi.fn(async () => {
        if (outcome === 'listing-failed') throw new Error('/private/token');
        return { listTools: async () => [{ name: 'search', description: 'Search records' }] };
      });
      vi.spyOn(McpRuntimeOwner.prototype, 'start').mockImplementation(async (options) => {
        if (outcome === 'no-runtime') return undefined;
        if (outcome === 'needs-auth') options.onAuthorizationUrl?.(new URL('https://login.test/'), 'example');
        else options.onServerStateChange?.({ serverName: 'example', state: 'connected', error: '/private/token' });
        // Only the runtime protocol consumed by settings is needed, no network transport.
        return {
          connectionsSettled: outcome === 'needs-auth' ? new Promise<void>(() => {}) : Promise.resolve(),
          services: { clientManager: { getServerState: () => 'not-connected', ensureConnected } },
        } as unknown as NonNullable<Awaited<ReturnType<McpRuntimeOwner['start']>>>;
      });
      const manager = new McpSettingsManager({ fs: hostFs, hostRuntime, proxyHost, path });
      try {
        const catalog = await manager.discover(REPOSITORY_ID, root, sync);
        expect(catalog.servers[0]).toMatchObject({
          name: 'example',
          credentialPresent: false,
          state: outcome === 'needs-auth' ? 'needs-auth' : outcome === 'no-runtime' ? 'not-connected' : 'connected',
          source: outcome === 'connected' ? 'live' : 'configured',
        });
        expect(catalog.servers[0]?.tools).toHaveLength(outcome === 'connected' ? 1 : 0);
        if (outcome === 'connected')
          expect(catalog.servers[0]?.tools[0]).toMatchObject({ name: 'search', description: 'Search records' });
        if (outcome === 'listing-failed') expect(catalog.servers[0]?.error).toContain('Live tool listing failed');
        expect(JSON.stringify(catalog)).not.toContain('/private/token');
        // Discovery releases its lock, including after a failed live tool listing.
        await manager.discover(REPOSITORY_ID, root, sync);
      } finally {
        await manager.dispose();
      }
    },
  );

  it('refuses unknown servers and unavailable credential storage before starting a runtime', async () => {
    const { root, sync } = repository();
    const start = vi.spyOn(McpRuntimeOwner.prototype, 'start');
    const manager = new McpSettingsManager({ fs: hostFs, hostRuntime, proxyHost, path });
    try {
      await expect(manager.authorize(REPOSITORY_ID, root, sync, 'missing')).rejects.toThrow('not enabled');
      await expect(manager.authorize(REPOSITORY_ID, root, sync, 'example')).rejects.toThrow('vault is unavailable');
      expect(start).not.toHaveBeenCalled();
    } finally {
      await manager.dispose();
    }
  });

  function twoServerRepository() {
    const root = temporaryDirectory('po-mcp-scoped-');
    const file = path.join(root, '.mcp.json');
    fs.writeFileSync(
      file,
      JSON.stringify({
        mcpServers: {
          alpha: { type: 'http', url: 'https://alpha.test/mcp', headers: { Authorization: 'Bearer ${env:ALPHA_KEY}' } },
          beta: { type: 'http', url: 'https://beta.test/mcp', headers: { Authorization: 'Bearer ${env:BETA_KEY}' } },
        },
      }),
    );
    return {
      root,
      sync: {
        fresh: true,
        reasons: [],
        mcpProjection: {
          version: 1 as const,
          enabled: true,
          fingerprint: 'test',
          repoRoot: root,
          stagingDirectory: path.join(root, '.staging'),
          sources: [
            {
              sourceId: 'repo',
              owner: 'repository' as const,
              format: 'native' as const,
              configPath: file,
              contentDigest: createHash('sha256').update(fs.readFileSync(file)).digest('hex'),
            },
          ],
        },
      },
    };
  }

  it('allows concurrent checks for different servers and different environments while fencing conflicts', async () => {
    const { root, sync } = twoServerRepository();
    const gates = new Map<string, () => void>();
    const starts: string[] = [];
    vi.spyOn(McpRuntimeOwner.prototype, 'start').mockImplementation(async (options) => {
      const configText = options.configSources.map((source) => fs.readFileSync(source.path, 'utf8')).join('\n');
      const servers = Object.keys((JSON.parse(configText) as { mcpServers: Record<string, unknown> }).mcpServers)
        .sort()
        .join(',');
      const key = `${options.environment?.ENV_TAG ?? 'default'}:${servers}`;
      starts.push(key);
      await new Promise<void>((resolve) => {
        gates.set(key, resolve);
      });
      return undefined;
    });
    const vaults = new Map([
      ['work', createMcpVault()],
      ['personal', createMcpVault()],
    ]);
    const adminVault = {
      ...createMcpVault(),
      async forTarget(environmentId: string) {
        const found = vaults.get(environmentId);
        if (!found) throw new Error('Environment unavailable.');
        return found;
      },
    };
    const manager = new McpSettingsManager({
      fs: hostFs,
      hostRuntime,
      proxyHost,
      path,
      tokenStore,
      vault: () => adminVault,
    });
    const workLive = { environmentId: 'work', environment: { ENV_TAG: 'work' }, pluginSources: [], diagnostics: [] };
    const personalLive = {
      environmentId: 'personal',
      environment: { ENV_TAG: 'personal' },
      pluginSources: [],
      diagnostics: [],
    };
    try {
      const alphaWork = manager.discover(REPOSITORY_ID, root, sync, workLive, { serverName: 'alpha' });
      await vi.waitFor(() => expect(starts).toContain('work:alpha'));
      const betaWork = manager.discover(REPOSITORY_ID, root, sync, workLive, { serverName: 'beta' });
      await vi.waitFor(() => expect(starts).toContain('work:beta'));
      const alphaPersonal = manager.discover(REPOSITORY_ID, root, sync, personalLive, { serverName: 'alpha' });
      await vi.waitFor(() => expect(starts).toContain('personal:alpha'));

      await expect(manager.discover(REPOSITORY_ID, root, sync, workLive, { serverName: 'alpha' })).rejects.toThrow(
        'MCP management is already active',
      );
      await expect(manager.authorize(REPOSITORY_ID, root, sync, 'alpha', undefined, workLive)).rejects.toThrow(
        'MCP management is already active',
      );
      await expect(manager.discover(REPOSITORY_ID, root, sync, workLive)).rejects.toThrow(
        'MCP management is already active',
      );

      gates.get('work:alpha')?.();
      gates.get('work:beta')?.();
      gates.get('personal:alpha')?.();
      const [a, b, p] = await Promise.all([alphaWork, betaWork, alphaPersonal]);
      expect(a.servers.map((server) => server.name)).toEqual(['alpha']);
      expect(b.servers.map((server) => server.name)).toEqual(['beta']);
      expect(p.servers.map((server) => server.name)).toEqual(['alpha']);

      const fullWork = manager.discover(REPOSITORY_ID, root, sync, workLive);
      await vi.waitFor(() => expect(starts).toContain('work:alpha,beta'));
      await expect(manager.discover(REPOSITORY_ID, root, sync, workLive, { serverName: 'alpha' })).rejects.toThrow(
        'MCP management is already active',
      );
      await expect(manager.authorize(REPOSITORY_ID, root, sync, 'alpha', undefined, workLive)).rejects.toThrow(
        'MCP management is already active',
      );
      const fullPersonal = manager.discover(REPOSITORY_ID, root, sync, personalLive);
      await vi.waitFor(() => expect(starts).toContain('personal:alpha,beta'));
      gates.get('work:alpha,beta')?.();
      gates.get('personal:alpha,beta')?.();
      await Promise.all([fullWork, fullPersonal]);
    } finally {
      for (const release of gates.values()) release();
      await manager.dispose();
    }
  });

  it('restricts single-server discovery config, credentials, and state events to that server', async () => {
    const { root, sync } = twoServerRepository();
    const readToken = vi.fn(async () => undefined);
    const scopedTokenStore: TokenStore = { read: readToken, async write() {}, async clear() {} };
    const seenConfigs: string[] = [];
    vi.spyOn(McpRuntimeOwner.prototype, 'start').mockImplementation(async (options) => {
      for (const source of options.configSources) {
        seenConfigs.push(fs.readFileSync(source.path, 'utf8'));
      }
      options.onServerStateChange?.({ serverName: 'beta', state: 'failed', error: 'wrong server' });
      options.onAuthorizationUrl?.(new URL('https://beta.test/auth'), 'beta');
      options.onServerStateChange?.({ serverName: 'alpha', state: 'needs-auth' });
      return undefined;
    });
    const manager = new McpSettingsManager({ fs: hostFs, hostRuntime, proxyHost, path, tokenStore: scopedTokenStore });
    try {
      const catalog = await manager.discover(REPOSITORY_ID, root, sync, undefined, { serverName: 'alpha' });
      expect(catalog.servers.map((server) => server.name)).toEqual(['alpha']);
      expect(catalog.servers[0]?.state).toBe('needs-auth');
      expect(readToken).toHaveBeenCalledWith('alpha');
      expect(readToken).not.toHaveBeenCalledWith('beta');
      expect(seenConfigs.join('\n')).toContain('alpha');
      expect(seenConfigs.join('\n')).not.toContain('beta');
    } finally {
      await manager.dispose();
    }
  });

  it('rejects unknown server, missing serverName for expectedPluginOwner, and mismatched expectedPluginOwner on discover', async () => {
    const { root, sync } = twoServerRepository();
    const start = vi.spyOn(McpRuntimeOwner.prototype, 'start');
    const manager = new McpSettingsManager({ fs: hostFs, hostRuntime, proxyHost, path, tokenStore });
    const expected = { pluginId: 'a'.repeat(64), pluginName: 'wrong-plugin' };
    try {
      await expect(manager.discover(REPOSITORY_ID, root, sync, undefined, { serverName: 'missing' })).rejects.toThrow(
        'not enabled',
      );
      await expect(
        manager.discover(REPOSITORY_ID, root, sync, undefined, { expectedPluginOwner: expected }),
      ).rejects.toThrow('serverName is required');
      await expect(
        manager.discover(REPOSITORY_ID, root, sync, undefined, { serverName: 'alpha', expectedPluginOwner: expected }),
      ).rejects.toBeInstanceOf(McpPluginOwnerChanged);
      expect(start).not.toHaveBeenCalled();
    } finally {
      await manager.dispose();
    }
  });
});
