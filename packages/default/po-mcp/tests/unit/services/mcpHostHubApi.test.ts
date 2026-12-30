import fs from 'node:fs';
import os from 'node:os';

import type { PoApiHandler } from '@agimon-ai/po-core/packageApi';
import { assertContractSurface } from '@agimon-ai/po-core/testing';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import type { McpVault } from '@agimon-ai/po-vault';
import { afterEach, describe, expect, it } from 'vitest';

import { VAULT_UNAVAILABLE } from '../../../src/constants/mcp';
import { apiContracts } from '../../../src/schemas/apiContracts';
import { createMcpHostHubApi } from '../../../src/services/mcpHostHubApi';
import { createMcpHostSettings, MCP_SETTINGS_FILE } from '../../../src/services/mcpHostSettings';
import { mcpSecretVaultKey } from '../../../src/services/mcpSecrets';
import { mcpServerRevision } from '../../../src/services/mcpServerConfig';
import type { McpMutateServerResult } from '../../../src/types/webMcp';
import { path } from '../../hostPath';
import { createMcpVault } from '../../mcpVault';

const REMOTE = { type: 'http' as const, url: 'https://example.test/mcp', headers: { Authorization: 'Bearer abc' } };
const REPOSITORY_ID = `repo-${'a'.repeat(24)}`;
const FLOW_ID = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

function fixture(options: { vault?: McpVault | undefined; home?: boolean } = { vault: createMcpVault(), home: true }) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'po-mcp-host-api-'));
  directories.push(home);
  const hostFs = createNodePlatform().env(home);
  const settings = createMcpHostSettings(path, () => hostFs);
  const api = createMcpHostHubApi({ path, fs: () => hostFs, vault: () => options.vault, settings });
  const handler: PoApiHandler = api.start({
    scope: 'host',
    onNotice: () => undefined,
    ...(options.home === false ? {} : { homeDirectory: home, environment: {} }),
  });
  const call = async (method: string, route: string, body?: unknown) => {
    const response = await handler.fetch(
      new Request(`http://po.test${route}`, {
        method,
        ...(body === undefined
          ? {}
          : {
              headers: { 'content-type': 'application/json' },
              body: typeof body === 'string' ? body : JSON.stringify(body),
            }),
      }),
    );
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  };
  return {
    api,
    call,
    settings,
    vault: options.vault,
    configFile: path.join(home, '.po', 'mcp.json'),
    settingsFile: path.join(home, '.po', MCP_SETTINGS_FILE),
  };
}

const add = (name: string, entry: unknown, extra: Record<string, unknown> = {}) => ({
  scope: 'host',
  name,
  entry,
  ...extra,
});
const savedServers = (file: string) =>
  (JSON.parse(fs.readFileSync(file, 'utf8')) as { mcpServers: Record<string, unknown> }).mcpServers;

describe('mcpHostHubApi settings', () => {
  it('refuses the old scope and does not serve the old listing route', async () => {
    const { call } = fixture();
    expect(await call('POST', '/servers', { scope: 'global', name: 'docs' })).toEqual({
      status: 400,
      body: { error: "The 'global' scope was renamed to 'host'. Update this client." },
    });
    expect((await call('GET', '/servers/global')).status).toBe(404);
  });

  it('reads approval as off until saved, saves it through the host filesystem and reads it back', async () => {
    const { call, settingsFile, settings } = fixture();
    const edgeCapabilities = { localCommands: false, liveRemoval: false };
    expect(await call('GET', '/settings')).toEqual({
      status: 200,
      body: { autoApproveDestructiveTools: false, capabilities: edgeCapabilities },
    });

    expect(await call('PUT', '/settings', { autoApproveDestructiveTools: true })).toEqual({
      status: 200,
      body: { autoApproveDestructiveTools: true, capabilities: edgeCapabilities },
    });

    expect(JSON.parse(fs.readFileSync(settingsFile, 'utf8'))).toEqual({ autoApproveDestructiveTools: true });
    expect(settings.autoApprove()).toBe(true);
    expect((await call('GET', '/settings')).body).toEqual({
      autoApproveDestructiveTools: true,
      capabilities: edgeCapabilities,
    });
  });

  it.each([
    ['an extra key', { autoApproveDestructiveTools: true, other: 1 }],
    ['a non-boolean flag', { autoApproveDestructiveTools: 'yes' }],
    ['an empty body', {}],
    ['malformed JSON', '{'],
  ])('refuses a save with %s and stores nothing', async (_label, body) => {
    const { call, settingsFile, settings } = fixture();
    expect((await call('PUT', '/settings', body)).status).toBe(400);
    expect(fs.existsSync(settingsFile)).toBe(false);
    expect(settings.autoApprove()).toBe(false);
  });

  it('fails closed on an unreadable settings file instead of reporting it off', async () => {
    const { call, settingsFile, settings } = fixture();
    fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
    fs.writeFileSync(settingsFile, '{ nope');

    const read = await call('GET', '/settings');
    expect(read.status).toBe(500);
    expect(read.body.error).toContain(MCP_SETTINGS_FILE);
    const save = await call('PUT', '/settings', { autoApproveDestructiveTools: true });
    expect(save.status).toBe(500);
    expect(fs.readFileSync(settingsFile, 'utf8')).toBe('{ nope');
    expect(settings.autoApprove()).toBe(false);
  });

  it('answers 503 on every home-dependent route when the host admitted no home directory', async () => {
    const { call } = fixture({ vault: createMcpVault(), home: false });
    expect((await call('GET', '/settings')).status).toBe(503);
    expect((await call('GET', '/servers/host')).status).toBe(503);
    expect((await call('POST', '/servers', add('docs', REMOTE))).status).toBe(503);
    expect((await call('DELETE', '/servers', { scope: 'host', name: 'docs', revision: 'a'.repeat(64) })).status).toBe(
      503,
    );
  });
});

describe('mcpHostHubApi personal servers', () => {
  it('adds a remote server, lists it without its headers and refuses a duplicate', async () => {
    const { call, configFile } = fixture();
    expect(await call('POST', '/servers', add('docs', REMOTE))).toEqual({
      status: 201,
      body: { scope: 'host', name: 'docs' },
    });
    expect(savedServers(configFile).docs).toEqual(REMOTE);

    const listed = await call('GET', '/servers/host');
    expect(listed.status).toBe(200);
    expect(listed.body).toEqual({
      servers: [
        expect.objectContaining({
          name: 'docs',
          kind: 'remote',
          target: 'https://example.test/mcp',
          management: expect.objectContaining({ owner: 'host', canEdit: true, canRemove: true }),
        }),
      ],
    });
    expect(JSON.stringify(listed.body)).not.toContain('Bearer abc');
    expect((await call('POST', '/servers', add('docs', REMOTE))).status).toBe(409);
  });

  it('uses only the requested environment when storing a server secret', async () => {
    const vault = createMcpVault();
    const { call, configFile } = fixture({ vault, home: true });
    const request = add('docs', REMOTE, { secretFields: ['Authorization'] });
    expect((await call('POST', '/servers', { ...request, environmentId: '' })).status).toBe(400);
    expect((await call('POST', '/servers', { ...request, environmentId: 'work' })).status).toBe(201);
    const key = mcpSecretVaultKey('user', 'docs-Authorization');
    expect(await vault.secrets.get(key)).toBeUndefined();
    expect(await (await vault.forTarget('work')).secrets.getOwn(key)).toBeDefined();
    expect(fs.readFileSync(configFile, 'utf8')).not.toContain('work');
  });

  it('moves a marked header into the vault and keeps its value out of the file', async () => {
    const { call, configFile, vault } = fixture();
    const created = await call('POST', '/servers', add('docs', REMOTE, { secretFields: ['Authorization'] }));
    expect(created.status).toBe(201);

    expect(fs.readFileSync(configFile, 'utf8')).not.toContain('Bearer abc');
    expect(savedServers(configFile).docs).toEqual({
      type: 'http',
      url: REMOTE.url,
      headers: { Authorization: '${vault:docs-Authorization}' },
    });
    expect((await vault!.secrets.get(mcpSecretVaultKey('user', 'docs-Authorization')))?.value).toEqual({
      value: 'Bearer abc',
      boundTo: { origin: 'https://example.test' },
    });
  });

  it('answers 503 and writes nothing when a secret has no vault to go to', async () => {
    const { call, configFile } = fixture({ vault: undefined, home: true });
    const refused = await call('POST', '/servers', add('docs', REMOTE, { secretFields: ['Authorization'] }));
    expect(refused).toEqual({ status: 503, body: { error: VAULT_UNAVAILABLE } });
    expect(fs.existsSync(configFile)).toBe(false);
  });

  it.each([
    ['without confirmation', undefined],
    ['with confirmation', true],
  ])('refuses a local command server %s, saying the host cannot run it', async (_label, trusted) => {
    const { call, configFile } = fixture();
    const refused = await call('POST', '/servers', add('local', { command: 'node', args: ['server.js'] }, { trusted }));
    expect(refused.status).toBe(501);
    expect(String(refused.body.error)).toContain('Local command servers cannot run on this host');
    expect(fs.existsSync(configFile)).toBe(false);
  });

  it.each([
    ['a bad name', add('bad name', REMOTE)],
    ['no scope', { name: 'docs', entry: REMOTE }],
    ['a plugin target', add('docs', REMOTE, { target: { kind: 'repository' } })],
    ['a non-http address', add('docs', { type: 'http', url: 'ftp://example.test' })],
    ['malformed JSON', '{'],
  ])('rejects %s with 400', async (_label, body) => {
    const { call, configFile } = fixture();
    expect((await call('POST', '/servers', body)).status).toBe(400);
    expect(fs.existsSync(configFile)).toBe(false);
  });

  it('removes a server by its revision, telling no session itself and asking for no po sync', async () => {
    const { call, configFile } = fixture();
    await call('POST', '/servers', add('docs', REMOTE));
    await call('POST', '/servers', add('other', { type: 'http', url: 'https://other.test/mcp' }));

    const removed = await call('DELETE', '/servers', {
      scope: 'host',
      name: 'docs',
      revision: mcpServerRevision(REMOTE),
    });

    // Sessions on this host follow the host's own change report, and there is no agent config to sync.
    const expected = {
      scope: 'host',
      name: 'docs',
      credentialsPreserved: true,
      liveSessionsChanged: false,
      syncRequired: false,
      shadowedDefinition: 'possible',
    } satisfies McpMutateServerResult;
    expect(removed).toEqual({ status: 200, body: expected });
    expect(Object.keys(savedServers(configFile))).toEqual(['other']);
  });

  it('refuses a stale revision and a removal that carries an entry', async () => {
    const { call, configFile } = fixture();
    await call('POST', '/servers', add('docs', REMOTE));
    const saved = fs.readFileSync(configFile, 'utf8');

    expect((await call('DELETE', '/servers', { scope: 'host', name: 'docs', revision: 'f'.repeat(64) })).status).toBe(
      409,
    );
    const withEntry = await call('DELETE', '/servers', {
      scope: 'host',
      name: 'docs',
      revision: mcpServerRevision(REMOTE),
      entry: REMOTE,
    });
    expect(withEntry.status).toBe(400);
    expect(fs.readFileSync(configFile, 'utf8')).toBe(saved);
  });

  it('edits headers in place, and refuses to point a saved server somewhere new', async () => {
    const { call, configFile } = fixture();
    await call('POST', '/servers', add('docs', REMOTE));
    const edit = await call('PATCH', '/servers', {
      scope: 'host',
      name: 'docs',
      revision: mcpServerRevision(REMOTE),
      entry: { type: 'http', url: REMOTE.url, headers: { 'X-Team': 'blue' } },
    });
    expect(edit.status).toBe(200);
    expect(edit.body).toMatchObject({ shadowedDefinition: 'none', liveSessionsChanged: false });
    expect(savedServers(configFile).docs).toEqual({
      type: 'http',
      url: REMOTE.url,
      headers: { Authorization: 'Bearer abc', 'X-Team': 'blue' },
    });

    const moved = await call('PATCH', '/servers', {
      scope: 'host',
      name: 'docs',
      revision: mcpServerRevision(savedServers(configFile).docs),
      entry: { type: 'http', url: 'https://elsewhere.test/mcp' },
    });
    expect(moved.status).toBe(409);
  });

  it('refuses to turn a saved server into a local command', async () => {
    const { call, configFile } = fixture();
    await call('POST', '/servers', add('docs', REMOTE));
    const saved = fs.readFileSync(configFile, 'utf8');
    const refused = await call('PATCH', '/servers', {
      scope: 'host',
      name: 'docs',
      revision: mcpServerRevision(REMOTE),
      entry: { command: 'node', args: [] },
      trusted: true,
    });
    expect(refused.status).toBe(501);
    expect(fs.readFileSync(configFile, 'utf8')).toBe(saved);
  });

  it('answers 503 when the vault itself reports it is unavailable, and writes no config', async () => {
    // The cloud vault throws a coded error, not VAULT_UNAVAILABLE, when it has no key to seal with.
    const vault = {
      secrets: {
        get: async () => undefined,
        getOwn: async () => undefined,
        delete: async () => undefined,
        put: async () => {
          throw Object.assign(new Error('sealed'), { code: 'unavailable' });
        },
      },
    } as unknown as McpVault;
    const { call, configFile } = fixture({ vault, home: true });
    const refused = await call('POST', '/servers', add('docs', REMOTE, { secretFields: ['Authorization'] }));
    expect(refused).toEqual({ status: 503, body: { error: VAULT_UNAVAILABLE } });
    expect(fs.existsSync(configFile)).toBe(false);
  });

  it.each([
    ['malformed JSON', '{'],
    ['an unknown field', { scope: 'host', name: 'docs', revision: 'a'.repeat(64), extra: 1 }],
    ['a revision that is not a digest', { scope: 'host', name: 'docs', revision: 'latest' }],
    ['no scope', { name: 'docs', revision: 'a'.repeat(64) }],
    ['an empty name', { scope: 'host', name: '', revision: 'a'.repeat(64) }],
    ['a write target', { scope: 'host', name: 'docs', revision: 'a'.repeat(64), target: { kind: 'repository' } }],
  ])('rejects a removal with %s and changes nothing', async (_label, body) => {
    const { call, configFile } = fixture();
    await call('POST', '/servers', add('docs', REMOTE));
    const saved = fs.readFileSync(configFile, 'utf8');
    expect((await call('DELETE', '/servers', body)).status).toBe(400);
    expect(fs.readFileSync(configFile, 'utf8')).toBe(saved);
  });

  it('rejects an edit whose entry is not a valid remote server', async () => {
    const { call, configFile } = fixture();
    await call('POST', '/servers', add('docs', REMOTE));
    const saved = fs.readFileSync(configFile, 'utf8');
    const edit = await call('PATCH', '/servers', {
      scope: 'host',
      name: 'docs',
      revision: mcpServerRevision(REMOTE),
      entry: { type: 'http', url: 'ftp://example.test' },
    });
    expect(edit.status).toBe(400);
    expect(fs.readFileSync(configFile, 'utf8')).toBe(saved);
  });

  it('answers 500 rather than success when the personal config cannot be read to save into', async () => {
    const { call, configFile } = fixture();
    fs.mkdirSync(configFile, { recursive: true });
    expect((await call('POST', '/servers', add('docs', REMOTE))).status).toBe(500);
    const removal = { scope: 'host', name: 'docs', revision: 'a'.repeat(64) };
    expect((await call('DELETE', '/servers', removal)).status).toBe(500);
  });

  it('answers 500 rather than an empty list when the personal config cannot be read', async () => {
    const { call, configFile } = fixture();
    fs.mkdirSync(path.dirname(configFile), { recursive: true });
    fs.writeFileSync(configFile, '{ nope');
    expect((await call('GET', '/servers/host')).status).toBe(409);
    fs.rmSync(configFile);
    fs.mkdirSync(configFile);
    expect((await call('GET', '/servers/host')).status).toBe(500);
  });
});

describe('mcpHostHubApi routes this host cannot serve', () => {
  const unavailable = 'not available on this host';

  it.each([
    ['GET', `/repository?repositoryId=${REPOSITORY_ID}`, undefined],
    ['POST', '/repository/discover', { repositoryId: REPOSITORY_ID }],
    ['POST', '/repository/authorize', { repositoryId: REPOSITORY_ID, serverName: 'docs' }],
    ['GET', `/repository/authorize/${FLOW_ID}?repositoryId=${REPOSITORY_ID}`, undefined],
    ['DELETE', `/repository/authorize/${FLOW_ID}?repositoryId=${REPOSITORY_ID}`, undefined],
  ])('answers %s %s with an explicit 501, never an empty catalog', async (method, route, body) => {
    const { call } = fixture();
    const refused = await call(method, route, body);
    expect(refused.status).toBe(501);
    expect(String(refused.body.error)).toContain(unavailable);
  });

  it('refuses repository-scoped additions and changes with 501 and writes nothing', async () => {
    const { call, configFile } = fixture();
    const repositoryAdd = await call('POST', '/servers', {
      ...add('docs', REMOTE),
      scope: 'repository',
      repositoryId: REPOSITORY_ID,
    });
    expect(repositoryAdd.status).toBe(501);
    const revision = 'a'.repeat(64);
    for (const method of ['PATCH', 'DELETE']) {
      const body = { scope: 'repository', repositoryId: REPOSITORY_ID, name: 'docs', revision };
      expect((await call(method, '/servers', body)).status).toBe(501);
    }
    const host = { scope: 'host', repositoryId: REPOSITORY_ID, name: 'docs', revision };
    expect((await call('DELETE', '/servers', host)).status).toBe(501);
    expect(fs.existsSync(configFile)).toBe(false);
  });

  it('keeps 404 for a path nothing declares', async () => {
    const { call } = fixture();
    expect((await call('GET', '/nothing-here')).status).toBe(404);
  });

  it('serves every route the contract declares at the host scope', async () => {
    const { api } = fixture();
    await expect(
      assertContractSurface({ contract: apiContracts, scope: 'host', apis: [api] }),
    ).resolves.toBeUndefined();
  });
});
