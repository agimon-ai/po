import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';

import { PO_MCP_SESSION_ENV_VAR } from '@agimon-ai/po-core/mcpSession';
import type { PoApiContext } from '@agimon-ai/po-core/packageApi';
import type { McpSecretTarget } from '@agimon-ai/po-mcp-proxy';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createMcpHubApi } from '../src/services/mcpHubApi';
import {
  pluginPathMcpScope,
  projectedSourceMcpScope,
  repositoryMcpScope,
  USER_MCP_SCOPE,
} from '../src/services/mcpScope';
import {
  argsDigest,
  createSecretResolver,
  definitionBinding,
  mcpSecretVaultKey,
  missingSecretNames,
  prepareSecretAddition,
  storeSecret,
  writeSecrets,
  withVaultFallback,
} from '../src/services/mcpSecrets';
import { McpSession } from '../src/services/mcpSession';
import { createMcpSessionApi } from '../src/services/mcpSessionApi';
import { McpSettingsManager, VAULT_UNAVAILABLE } from '../src/services/mcpSettingsManager';
import { formatMcpSessionAuthStatus, parseMcpSessionAuthStatus } from '../src/types/webMcp';
import { configFiles, hostFs, path, proxyHost } from './hostPath';
import { createMcpVault } from './mcpVault';

const CANARY = `po-secret-canary-${Math.random().toString(36).slice(2)}`;
const REPOSITORY_ID = `repo-${'b'.repeat(24)}`;
const FIXTURE = path.join(import.meta.dirname, 'fixtures', 'secretEnvServer.mjs');
// Keep the real stdio child without requiring a running Po process registry.
const fixtureHost = {
  ...proxyHost,
  registry: {
    request: vi.fn().mockImplementation(async (op: string) => {
      if (op === 'process/register') return { leaseId: crypto.randomUUID(), generation: 1 };
      if (op === 'process/release') return { released: true };
      throw new Error('Unexpected registry operation: ' + op);
    }),
  },
};

const directories: string[] = [];
const sessions: McpSession[] = [];
afterEach(async () => {
  await Promise.all(sessions.splice(0).map((session) => session.dispose()));
  for (const directory of directories.splice(0)) {
    fs.chmodSync(directory, 0o700);
    fs.rmSync(directory, { recursive: true, force: true });
  }
  vi.restoreAllMocks();
});

function temporaryDirectory(prefix: string): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  directories.push(directory);
  return directory;
}

/** Every regular file under a root, read as text, so a plaintext secret anywhere is found. */
function filesContaining(root: string, needle: string): string[] {
  if (!fs.existsSync(root)) return [];
  const hits: string[] = [];
  for (const entry of fs.readdirSync(root, { withFileTypes: true, recursive: true })) {
    if (!entry.isFile()) continue;
    const file = path.join(entry.parentPath, entry.name);
    try {
      if (fs.readFileSync(file, 'utf8').includes(needle)) hits.push(file);
    } catch (error) {
      // A file removed after listing (staging cleanup) holds nothing; any other failure is an unchecked file.
      if ((error as { code?: string }).code !== 'ENOENT') throw error;
    }
  }
  return hits;
}

const httpTarget = (overrides: Partial<McpSecretTarget> = {}): McpSecretTarget => ({
  serverName: 'remote',
  field: 'header',
  key: 'Authorization',
  name: 'remote-Authorization',
  transport: 'http',
  origin: 'https://api.example.test',
  ...overrides,
});

describe('prepareSecretAddition', () => {
  it('moves named header values into vault writes bound to the origin, leaving references', () => {
    const prepared = prepareSecretAddition(
      {
        name: 'linear',
        entry: { type: 'http', url: 'https://mcp.linear.app/mcp', headers: { Authorization: CANARY, 'X-Team': 'a' } },
      },
      ['Authorization'],
    );
    expect(prepared).toEqual({
      ok: true,
      value: {
        addition: {
          name: 'linear',
          entry: {
            type: 'http',
            url: 'https://mcp.linear.app/mcp',
            headers: { Authorization: '${vault:linear-Authorization}', 'X-Team': 'a' },
          },
        },
        secrets: [{ name: 'linear-Authorization', value: CANARY, boundTo: { origin: 'https://mcp.linear.app' } }],
      },
    });
  });

  it('binds an env secret to the command and its arguments', () => {
    const prepared = prepareSecretAddition(
      { name: 'fs', entry: { command: 'npx', args: ['-y', 'server'], env: { API_KEY: CANARY } } },
      ['API_KEY'],
    );
    expect(prepared.ok && prepared.value.secrets[0]?.boundTo).toEqual({
      command: 'npx',
      argsDigest: argsDigest('npx', ['-y', 'server']),
    });
    expect(prepared.ok && prepared.value.addition.entry).toEqual({
      command: 'npx',
      args: ['-y', 'server'],
      env: { API_KEY: '${vault:fs-API_KEY}' },
    });
  });

  it.each([
    ['plain http to a remote host', { type: 'http', url: 'http://remote.test/mcp', headers: { A: 'x' } }, ['A']],
    ['a field that was not entered', { type: 'http', url: 'https://remote.test/mcp', headers: { A: 'x' } }, ['B']],
    [
      'a value that is already a reference',
      { type: 'http', url: 'https://r.test', headers: { A: '${vault:x}' } },
      ['A'],
    ],
    ['a repeated field', { type: 'http', url: 'https://remote.test/mcp', headers: { A: 'x' } }, ['A', 'A']],
  ] as const)('refuses %s', (_label, entry, fields) => {
    expect(prepareSecretAddition({ name: 'svc', entry }, fields)).toMatchObject({ ok: false, status: 400 });
  });
});

describe('createSecretResolver', () => {
  it('rolls back Work writes without copying inherited secrets or undoing later replacements', async () => {
    const admin = createMcpVault();
    const work = await admin.forTarget('work');
    const key = mcpSecretVaultKey(USER_MCP_SCOPE, 'token');
    const write = { name: 'token', value: CANARY, boundTo: { origin: 'https://api.example.test' } };
    await storeSecret(admin, USER_MCP_SCOPE, write);
    const undo = await writeSecrets(work, USER_MCP_SCOPE, [{ ...write, value: 'override' }]);
    await undo();
    expect(await work.secrets.getOwn(key)).toBeUndefined();
    expect(await work.secrets.get(key)).toEqual(await admin.secrets.get(key));
    const undoLater = await writeSecrets(work, USER_MCP_SCOPE, [{ ...write, name: 'other' }, write]);
    await storeSecret(work, USER_MCP_SCOPE, { ...write, value: 'replacement' });
    const cause = new Error('Configuration write failed');
    await expect(undoLater(cause)).rejects.toMatchObject({
      message: 'MCP secret rollback incomplete (1 failed).',
      cause,
    });
    expect(await work.secrets.getOwn(mcpSecretVaultKey(USER_MCP_SCOPE, 'other'))).toBeUndefined();
    expect((await work.secrets.getOwn(key))?.value).toMatchObject({ value: 'replacement' });
  });

  it('keeps scopes apart: a repository layer gets nothing from user scope', async () => {
    const vault = createMcpVault();
    await storeSecret(vault, USER_MCP_SCOPE, {
      name: 'remote-Authorization',
      value: CANARY,
      boundTo: { origin: 'https://api.example.test' },
    });
    const onMissing = vi.fn();
    const asUser = createSecretResolver({ vault: () => vault, scopeOf: () => USER_MCP_SCOPE });
    const asRepository = createSecretResolver({ vault: () => vault, scopeOf: () => 'repository:abc', onMissing });
    await expect(asUser(httpTarget())).resolves.toBe(CANARY);
    await expect(asRepository(httpTarget())).resolves.toBeUndefined();
    expect(onMissing).toHaveBeenCalledWith(expect.objectContaining({ name: 'remote-Authorization' }));
  });

  it('refuses a changed origin, command or arguments', async () => {
    const vault = createMcpVault();
    const onMissing = vi.fn();
    const resolve = createSecretResolver({ vault: () => vault, scopeOf: () => USER_MCP_SCOPE, onMissing });
    await storeSecret(vault, USER_MCP_SCOPE, {
      name: 'remote-Authorization',
      value: CANARY,
      boundTo: { origin: 'https://api.example.test' },
    });
    await storeSecret(vault, USER_MCP_SCOPE, {
      name: 'local-KEY',
      value: CANARY,
      boundTo: { command: 'node', argsDigest: argsDigest('node', ['server.js']) },
    });
    const stdio = (command: string, args: string[]): McpSecretTarget => ({
      serverName: 'local',
      field: 'env',
      key: 'KEY',
      name: 'local-KEY',
      transport: 'stdio',
      command,
      args,
    });
    await expect(resolve(httpTarget({ origin: 'https://evil.test' }))).resolves.toBeUndefined();
    await expect(resolve(stdio('node', ['server.js']))).resolves.toBe(CANARY);
    await expect(resolve(stdio('bash', ['server.js']))).resolves.toBeUndefined();
    await expect(resolve(stdio('node', ['server.js', '--leak']))).resolves.toBeUndefined();
    expect(onMissing).toHaveBeenCalledTimes(3);
  });

  it('resolves nothing and records nothing for a server with no scope or a host with no vault', async () => {
    const onMissing = vi.fn();
    await expect(
      createSecretResolver({ vault: () => createMcpVault(), scopeOf: () => undefined, onMissing })(httpTarget()),
    ).resolves.toBeUndefined();
    await expect(
      createSecretResolver({ vault: () => undefined, scopeOf: () => USER_MCP_SCOPE, onMissing })(httpTarget()),
    ).resolves.toBeUndefined();
    expect(onMissing).not.toHaveBeenCalled();
  });
});

describe('adding a server with vault secrets', () => {
  function start(vault: ReturnType<typeof createMcpVault> | undefined) {
    vi.spyOn(McpSettingsManager.prototype, 'dispose').mockResolvedValue();
    const directory = temporaryDirectory('po-mcp-secret-add-');
    const repository = path.join(directory, 'repository');
    const home = path.join(directory, 'home');
    fs.mkdirSync(repository);
    fs.mkdirSync(home);
    const context: PoApiContext = {
      scope: 'host',
      onNotice: () => undefined,
      resolveRepository: () => repository,
      readRepositorySync: () => ({ fresh: true, reasons: [] }),
      homeDirectory: home,
      environment: {},
    };
    return {
      repository,
      home,
      handler: createMcpHubApi({ fs: () => hostFs, path, vault: () => vault }).start(context),
    };
  }
  const post = (body: unknown) =>
    new Request('http://po.test/servers', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  const remote = { type: 'http', url: 'https://mcp.linear.app/mcp', headers: { Authorization: CANARY } };

  it('writes the vault at the repository scope and only a reference into .mcp.json', async () => {
    const vault = createMcpVault();
    const { repository, handler } = start(vault);
    const response = await handler.fetch(
      post({
        scope: 'repository',
        repositoryId: REPOSITORY_ID,
        name: 'linear',
        entry: remote,
        secretFields: ['Authorization'],
      }),
    );
    expect(response.status).toBe(201);
    const written = fs.readFileSync(path.join(repository, '.mcp.json'), 'utf8');
    expect(written).not.toContain(CANARY);
    expect(JSON.parse(written).mcpServers.linear.headers).toEqual({ Authorization: '${vault:linear-Authorization}' });
    const record = await vault.secrets.get(
      mcpSecretVaultKey(await repositoryMcpScope(repository, path, configFiles), 'linear-Authorization'),
    );
    expect(record?.value).toEqual({ value: CANARY, boundTo: { origin: 'https://mcp.linear.app' } });
    handler.close();
  });

  it('rolls the new secrets back when the config cannot be written', async () => {
    const vault = createMcpVault();
    const { repository, handler } = start(vault);
    fs.chmodSync(repository, 0o500);
    try {
      const response = await handler.fetch(
        post({
          scope: 'repository',
          repositoryId: REPOSITORY_ID,
          name: 'linear',
          entry: remote,
          secretFields: ['Authorization'],
        }),
      );
      expect(response.status).toBe(500);
    } finally {
      fs.chmodSync(repository, 0o700);
    }
    const key = mcpSecretVaultKey(await repositoryMcpScope(repository, path, configFiles), 'linear-Authorization');
    await expect(vault.secrets.get(key)).resolves.toBeUndefined();
    expect(fs.existsSync(path.join(repository, '.mcp.json'))).toBe(false);
    handler.close();
  });

  it('answers 503 without a vault and writes nothing', async () => {
    const { home, handler } = start(undefined);
    const response = await handler.fetch(
      post({ scope: 'host', name: 'linear', entry: remote, secretFields: ['Authorization'] }),
    );
    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({ error: VAULT_UNAVAILABLE });
    expect(filesContaining(home, CANARY)).toEqual([]);
    expect(fs.existsSync(path.join(home, '.po', 'mcp.json'))).toBe(false);
    handler.close();
  });
});

describe('session status missingSecrets', () => {
  it('publishes valid names only and the validator refuses anything else', () => {
    const status = formatMcpSessionAuthStatus([
      { name: 'svc', state: 'failed', missingSecrets: ['good-name', 'bad name', `x${'y'.repeat(64)}`] },
    ]);
    expect(parseMcpSessionAuthStatus(status)).toEqual([
      { name: 'svc', state: 'failed', missingSecrets: ['good-name'] },
    ]);
    expect(
      parseMcpSessionAuthStatus(JSON.stringify([{ name: 'svc', state: 'failed', missingSecrets: ['bad name'] }])),
    ).toBeUndefined();
    expect(
      parseMcpSessionAuthStatus(JSON.stringify([{ name: 'svc', state: 'failed', missingSecrets: 'one' }])),
    ).toBeUndefined();
  });
});

describe('a missing ${vault:NAME} in a session', () => {
  it('is reported, supplied once through the session API, and the server reconnects with no plaintext on disk', async () => {
    const repoRoot = temporaryDirectory('po-mcp-secret-session-');
    const stagingDirectory = path.join(repoRoot, '.staging');
    fs.writeFileSync(
      path.join(repoRoot, '.mcp.json'),
      JSON.stringify({
        mcpServers: {
          fixture: { command: process.execPath, args: [FIXTURE], env: { API_KEY: '${vault:fixture-key}' } },
        },
      }),
    );
    const vault = createMcpVault();
    const session = new McpSession({
      fs: hostFs,
      proxyHost: fixtureHost,
      path,
      environment: { [PO_MCP_SESSION_ENV_VAR]: JSON.stringify({ repoRoot, stagingDirectory }) },
      tokenStore: { read: vi.fn(), write: vi.fn(), clear: vi.fn() },
      vault: () => vault,
    });
    sessions.push(session);
    await session.install();
    await session.start();

    await vi.waitFor(() => expect(session.missingSecrets('fixture')).toEqual(['fixture-key']), { timeout: 15_000 });
    const status = formatMcpSessionAuthStatus(
      session.getServers().map((server) => ({ ...server, missingSecrets: session.missingSecrets(server.name) })),
    );
    expect(parseMcpSessionAuthStatus(status)?.[0]).toMatchObject({ name: 'fixture', missingSecrets: ['fixture-key'] });

    const api = createMcpSessionApi(session, async () => () => 0).start({} as never);
    const supply = (body: unknown) =>
      api.fetch(
        new Request('http://po.test/secrets', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        }),
      );
    // Only a recorded miss is accepted.
    expect((await supply({ server: 'fixture', name: 'other-key', value: CANARY })).status).toBe(404);
    expect((await supply({ server: 'other', name: 'fixture-key', value: CANARY })).status).toBe(404);
    const accepted = await supply({ server: 'fixture', name: 'fixture-key', value: CANARY });
    expect(accepted.status).toBe(200);
    expect(await accepted.text()).not.toContain(CANARY);

    await vi.waitFor(
      () => expect(session.getServers().find((server) => server.name === 'fixture')?.state).toBe('connected'),
      { timeout: 15_000 },
    );
    expect(session.missingSecrets('fixture')).toEqual([]);
    await vi.waitFor(() => expect(session.activeToolDefinitions()).toHaveLength(1), { timeout: 15_000 });
    const result = await session.callTool(session.activeToolDefinitions()[0]!, {});
    expect(result.content[0]).toMatchObject({ type: 'text', text: String(CANARY.length) });

    const record = await vault.secrets.get(
      mcpSecretVaultKey(await repositoryMcpScope(repoRoot, path, configFiles), 'fixture-key'),
    );
    expect(record?.value).toEqual({
      value: CANARY,
      boundTo: { command: process.execPath, argsDigest: argsDigest(process.execPath, [FIXTURE]) },
    });

    // Leak scan: the repository (compat .mcp.json and the staging folder), this run's temp folder,
    // the definitions cache and everything else under ~/.mcp-proxy, plus the published status.
    expect(filesContaining(repoRoot, CANARY)).toEqual([]);
    expect(filesContaining(path.join(os.homedir(), '.mcp-proxy'), CANARY)).toEqual([]);
    expect(JSON.stringify(session.getServers())).not.toContain(CANARY);
    expect(JSON.stringify(session.getDiagnostics())).not.toContain(CANARY);
    expect(
      formatMcpSessionAuthStatus(
        session.getServers().map((server) => ({ ...server, missingSecrets: session.missingSecrets(server.name) })),
      ),
    ).not.toContain(CANARY);
  }, 40_000);
});

describe("a plugin's ${VAR} key with nothing in the environment", () => {
  it('becomes a Vault reference only for plugin header and env values the environment leaves unset', () => {
    const definition = {
      url: 'https://${HOST}/mcp',
      headers: { Authorization: 'Bearer ${TOKEN}', Org: '${ORG}' },
    };
    expect(withVaultFallback(definition, { ORG: 'agimon' })).toEqual({
      changed: true,
      definition: {
        url: 'https://${HOST}/mcp',
        headers: { Authorization: 'Bearer ${vault:TOKEN}', Org: '${ORG}' },
      },
    });
    const local = { command: 'node', args: ['${ROOT}/s.js'], env: { KEY: '${KEY}' } };
    expect(withVaultFallback(local, { KEY: 'set' })).toEqual({ changed: false, definition: local });
    expect(definitionBinding({ url: 'https://mcp.sentry.io/mcp' })).toEqual({ origin: 'https://mcp.sentry.io' });
    expect(definitionBinding({ url: 'https://${HOST}/mcp' })).toBeUndefined();
    expect(definitionBinding({ url: 'http://example.com/mcp' })).toBeUndefined();
  });

  it('is listed as missing, stored once through Add key, and then no longer missing', async () => {
    const root = temporaryDirectory('po-mcp-plugin-key-');
    const plugin = path.join(root, 'plugin', '.mcp.json');
    fs.mkdirSync(path.dirname(plugin), { recursive: true });
    fs.writeFileSync(
      plugin,
      JSON.stringify({
        mcpServers: {
          sentry: {
            type: 'http',
            url: 'https://mcp.sentry.io/mcp',
            headers: { Authorization: '${SENTRY_AUTH_TOKEN}' },
          },
        },
      }),
    );
    const source = {
      sourceId: `plugin:${'c'.repeat(64)}`,
      owner: 'plugin' as const,
      format: 'native' as const,
      configPath: plugin,
      contentDigest: createHash('sha256').update(fs.readFileSync(plugin)).digest('hex'),
    };
    const sync = {
      fresh: true,
      reasons: [],
      mcpProjection: {
        version: 1 as const,
        enabled: true,
        fingerprint: 'test',
        repoRoot: root,
        stagingDirectory: path.join(root, '.staging'),
        sources: [source],
      },
    };
    const vault = createMcpVault();
    const manager = new McpSettingsManager({ fs: hostFs, path, vault: () => vault });
    const live = { pluginSources: [], diagnostics: [], environment: {} };
    const catalog = async () => (await manager.readCatalog(REPOSITORY_ID, root, sync, live)).servers;

    expect((await catalog())[0]?.pluginOwner).toBeUndefined();
    expect(await catalog()).toEqual([
      expect.objectContaining({ name: 'sentry', missingSecrets: ['SENTRY_AUTH_TOKEN'] }),
    ]);
    await expect(
      manager.supplySecret(REPOSITORY_ID, root, sync, { serverName: 'sentry', name: 'OTHER', value: CANARY }, live),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      manager.supplySecret(
        REPOSITORY_ID,
        root,
        sync,
        { serverName: 'nope', name: 'SENTRY_AUTH_TOKEN', value: CANARY },
        live,
      ),
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      manager.supplySecret(
        REPOSITORY_ID,
        root,
        sync,
        { serverName: 'sentry', name: 'SENTRY_AUTH_TOKEN', value: CANARY },
        live,
      ),
    ).resolves.toEqual({ server: 'sentry', name: 'SENTRY_AUTH_TOKEN' });

    const scope = await projectedSourceMcpScope(source, root, path, configFiles);
    expect((await vault.secrets.get(mcpSecretVaultKey(scope, 'SENTRY_AUTH_TOKEN')))?.value).toEqual({
      value: CANARY,
      boundTo: { origin: 'https://mcp.sentry.io' },
    });
    expect(await catalog()).toEqual([expect.objectContaining({ name: 'sentry', missingSecrets: [] })]);
    // The plugin's own file still names the variable; only the staged copy refers to Vault.
    expect(fs.readFileSync(plugin, 'utf8')).toContain('${SENTRY_AUTH_TOKEN}');
    expect(filesContaining(root, CANARY)).toEqual([]);
    await manager.dispose();
  });

  it('stays listed as missing after a check, not only on the cached read', async () => {
    const root = temporaryDirectory('po-mcp-plugin-key-discover-');
    const plugin = path.join(root, 'plugin', '.mcp.json');
    fs.mkdirSync(path.dirname(plugin), { recursive: true });
    fs.writeFileSync(
      plugin,
      JSON.stringify({
        mcpServers: { keyed: { command: process.execPath, args: [FIXTURE], env: { API_KEY: '${API_KEY}' } } },
      }),
    );
    const source = {
      sourceId: `plugin:${'d'.repeat(64)}`,
      owner: 'plugin' as const,
      format: 'native' as const,
      configPath: plugin,
      contentDigest: createHash('sha256').update(fs.readFileSync(plugin)).digest('hex'),
    };
    const sync = {
      fresh: true,
      reasons: [],
      mcpProjection: {
        version: 1 as const,
        enabled: true,
        fingerprint: 'test',
        repoRoot: root,
        stagingDirectory: path.join(root, '.staging'),
        sources: [source],
      },
    };
    const manager = new McpSettingsManager({ fs: hostFs, path, proxyHost, vault: () => createMcpVault() });
    const discovered = await manager.discover(REPOSITORY_ID, root, sync, {
      pluginSources: [source],
      plugins: [{ sourceId: source.sourceId, name: 'demo', installed: true }],
      diagnostics: [],
      environment: {},
    });
    expect(discovered.servers[0]?.pluginOwner).toEqual({ pluginId: 'd'.repeat(64), pluginName: 'demo' });
    expect(discovered.servers).toEqual([expect.objectContaining({ name: 'keyed', missingSecrets: ['API_KEY'] })]);
    await manager.dispose();
  });
  it('reaches a live session: missing until stored, then the server connects with it', async () => {
    const repoRoot = temporaryDirectory('po-mcp-plugin-key-session-');
    const stagingDirectory = path.join(repoRoot, '.staging');
    const plugin = path.join(repoRoot, 'plugins', 'fixture', '.mcp.json');
    fs.mkdirSync(path.dirname(plugin), { recursive: true });
    fs.writeFileSync(
      plugin,
      JSON.stringify({
        mcpServers: { fixture: { command: process.execPath, args: [FIXTURE], env: { API_KEY: '${API_KEY}' } } },
      }),
    );
    const vault = createMcpVault();
    const session = new McpSession({
      fs: hostFs,
      proxyHost: fixtureHost,
      path,
      environment: {
        [PO_MCP_SESSION_ENV_VAR]: JSON.stringify({ repoRoot, stagingDirectory, pluginConfigPaths: [plugin] }),
      },
      tokenStore: { read: vi.fn(), write: vi.fn(), clear: vi.fn() },
      vault: () => vault,
    });
    sessions.push(session);
    await session.install();
    await session.start();
    await vi.waitFor(() => expect(session.missingSecrets('fixture')).toEqual(['API_KEY']), { timeout: 15_000 });

    await storeSecret(vault, pluginPathMcpScope(plugin), {
      name: 'API_KEY',
      value: CANARY,
      boundTo: { command: process.execPath, argsDigest: argsDigest(process.execPath, [FIXTURE]) },
    });
    const api = createMcpSessionApi(session, async () => () => 0).start({} as never);
    // Supplying through the session as well proves the reference is the plugin's own scope.
    const supplied = await api.fetch(
      new Request('http://po.test/secrets', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ server: 'fixture', name: 'API_KEY', value: CANARY }),
      }),
    );
    expect(supplied.status).toBe(200);
    await vi.waitFor(
      () => expect(session.getServers().find((server) => server.name === 'fixture')?.state).toBe('connected'),
      { timeout: 15_000 },
    );
    await vi.waitFor(() => expect(session.activeToolDefinitions()).toHaveLength(1), { timeout: 15_000 });
    const result = await session.callTool(session.activeToolDefinitions()[0]!, {});
    expect(result.content[0]).toMatchObject({ type: 'text', text: String(CANARY.length) });
    expect(filesContaining(repoRoot, CANARY)).toEqual([]);
  }, 40_000);

  it('leaves a repository server and a set variable alone', async () => {
    const vault = createMcpVault();
    expect(await missingSecretNames(vault, 'scope', { command: 'node', args: [], env: { KEY: '${KEY}' } })).toEqual([]);
    expect(withVaultFallback({ env: { KEY: '${KEY}' } }, { KEY: 'from-env' }).changed).toBe(false);
  });
});
