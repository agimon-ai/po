import fs from 'node:fs';
import os from 'node:os';

import type { PoApiContext } from '@agimon-ai/po-core/packageApi';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Value } from 'typebox/value';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { McpPluginOwnerChanged } from '../src/dataTypes/mcpSettingsErrors';
import { apiContracts } from '../src/schemas/apiContracts';
import { createMcpHostSettings } from '../src/services/mcpHostSettings';
import { createMcpHubApi } from '../src/services/mcpHubApi';
import { McpSettingsManager } from '../src/services/mcpSettingsManager';
import type { McpAuthorizationFlow, McpRepositoryCatalog } from '../src/types/webMcp';
import { hostFs, path } from './hostPath';

const mcpHubApi = createMcpHubApi({ fs: () => hostFs, path, vault: () => undefined });

const REPOSITORY_ID = `repo-${'a'.repeat(24)}`;
const WORKSPACE_ID = '4f4de908130477dba317d65a8f77f50a';
// The workspace registry mints new ids with crypto.randomUUID().
const REGISTRY_WORKSPACE_ID = '08a65fb3-158c-4fe4-981c-1ca2f394ccb0';
const REPOSITORY_ROOT = '/admitted/repository';
const FLOW_ID = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const SYNC = { fresh: true, reasons: [] };
const NO_LIVE = {
  environment: {},
  homeDirectory: undefined,
  userConfigPath: undefined,
  pluginSources: [],
  diagnostics: [],
};
const CATALOG: McpRepositoryCatalog = {
  repositoryId: REPOSITORY_ID,
  sync: SYNC,
  servers: [],
  droppedServers: [],
  diagnostics: [],
};
const FLOW: McpAuthorizationFlow = {
  id: FLOW_ID,
  repositoryId: REPOSITORY_ID,
  serverName: 'github',
  status: 'waiting',
  expiresAt: Date.now() + 60_000,
};

function startApi(overrides: Partial<PoApiContext> = {}) {
  vi.spyOn(McpSettingsManager.prototype, 'dispose').mockResolvedValue();
  return mcpHubApi.start({
    scope: 'host',
    onNotice: () => undefined,
    resolveRepository: () => REPOSITORY_ROOT,
    readRepositorySync: () => SYNC,
    ...overrides,
  });
}

function jsonRequest(path: string, body: unknown): Request {
  return new Request(`http://po.test${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('mcpHubApi routes', () => {
  it('reads the admitted repository catalog', async () => {
    const readCatalog = vi.spyOn(McpSettingsManager.prototype, 'readCatalog').mockResolvedValue(CATALOG);
    const handler = startApi();

    const response = await handler.fetch(new Request(`http://po.test/repository?repositoryId=${REPOSITORY_ID}`));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual(CATALOG);
    // The fourth argument is what settings reads live; with no home there is no user config or plugin list.
    expect(readCatalog).toHaveBeenCalledWith(REPOSITORY_ID, REPOSITORY_ROOT, SYNC, NO_LIVE);
    handler.close();
  });

  it.each([WORKSPACE_ID, REGISTRY_WORKSPACE_ID])('accepts the workspace ID %s published by the hub', async (id) => {
    const readCatalog = vi.spyOn(McpSettingsManager.prototype, 'readCatalog').mockResolvedValue(CATALOG);
    const handler = startApi();

    const response = await handler.fetch(new Request(`http://po.test/repository?repositoryId=${id}`));

    expect(response.status).toBe(200);
    expect(readCatalog).toHaveBeenCalledWith(id, REPOSITORY_ROOT, SYNC, NO_LIVE);
    handler.close();
  });

  it('reports catalog read failures without exposing internal errors', async () => {
    vi.spyOn(McpSettingsManager.prototype, 'readCatalog').mockRejectedValue(new Error('private path'));
    const onNotice = vi.fn();
    const handler = startApi({ readRepositorySync: undefined, onNotice });

    const response = await handler.fetch(new Request(`http://po.test/repository?repositoryId=${REPOSITORY_ID}`));

    expect(response.status).toBe(500);
    expect(onNotice).toHaveBeenCalledExactlyOnceWith('MCP catalog read failed (unexpected error).');
    await expect(response.json()).resolves.toEqual({ error: 'The synced MCP catalog could not be read.' });
    handler.close();
  });

  it.each([
    ['malformed JSON', '{'],
    ['oversized JSON', JSON.stringify({ repositoryId: REPOSITORY_ID, padding: 'x'.repeat(9_000) })],
  ])('rejects %s discovery bodies', async (_label, body) => {
    const handler = startApi();
    const response = await handler.fetch(new Request('http://po.test/repository/discover', { method: 'POST', body }));

    expect(response.status).toBe(400);
    handler.close();
  });

  it('discovers live capabilities for an admitted repository', async () => {
    const discover = vi.spyOn(McpSettingsManager.prototype, 'discover').mockResolvedValue(CATALOG);
    const handler = startApi();

    const response = await handler.fetch(jsonRequest('/repository/discover', { repositoryId: REPOSITORY_ID }));

    expect(response.status).toBe(200);
    expect(discover).toHaveBeenCalledWith(REPOSITORY_ID, REPOSITORY_ROOT, SYNC, NO_LIVE);
    handler.close();
  });

  it.each([
    ['already active', 409],
    ['Sync this repository before discovery.', 409],
    ['server is not enabled', 404],
    ['private failure', 500],
  ])('maps discovery failure "%s" to %s', async (message, status) => {
    vi.spyOn(McpSettingsManager.prototype, 'discover').mockRejectedValue(new Error(message));
    const handler = startApi();

    const response = await handler.fetch(jsonRequest('/repository/discover', { repositoryId: REPOSITORY_ID }));

    expect(response.status).toBe(status);
    handler.close();
  });

  it.each(['', `bad\u0000name`, 'x'.repeat(161)])('rejects invalid server name %j', async (serverName) => {
    const handler = startApi();
    const response = await handler.fetch(
      jsonRequest('/repository/authorize', { repositoryId: REPOSITORY_ID, serverName }),
    );

    expect(response.status).toBe(400);
    handler.close();
  });

  it('scopes catalog reads per request and separates sign-in removal from config removal', async () => {
    const read = vi.spyOn(McpSettingsManager.prototype, 'readCatalog').mockResolvedValue(CATALOG);
    const remove = vi.spyOn(McpSettingsManager.prototype, 'removeSignIn').mockResolvedValue();
    const handler = startApi();
    const url = 'http://po.test/repository?repositoryId=' + REPOSITORY_ID;
    await handler.fetch(new Request(url + '&environmentId=work'));
    await handler.fetch(new Request(url));
    expect(read.mock.calls.map((args) => args[3]?.environmentId)).toEqual(['work', undefined]);
    const request = { repositoryId: REPOSITORY_ID, serverName: 'github', confirmation: 'a'.repeat(64) };
    const send = (body: unknown) =>
      handler.fetch(new Request('http://po.test/repository/sign-in', { method: 'DELETE', body: JSON.stringify(body) }));
    expect((await send(request)).status).toBe(400);
    const response = await send({ ...request, environmentId: 'work' });
    expect(await response.json()).toEqual({ removed: true, configurationPreserved: true, providerRevoked: false });
    expect(remove).toHaveBeenCalledExactlyOnceWith(
      REPOSITORY_ID,
      REPOSITORY_ROOT,
      SYNC,
      'github',
      request.confirmation,
      { ...NO_LIVE, environmentId: 'work' },
    );
    handler.close();
  });

  it('starts authorization for a valid server', async () => {
    const authorize = vi.spyOn(McpSettingsManager.prototype, 'authorize').mockResolvedValue(FLOW);
    const handler = startApi();

    const response = await handler.fetch(
      jsonRequest('/repository/authorize', { repositoryId: REPOSITORY_ID, serverName: 'github' }),
    );

    expect(response.status).toBe(202);
    await expect(response.json()).resolves.toEqual(FLOW);
    // The fifth argument is the hub's redirect surface, absent unless the host
    // offers one, which leaves the proxy's own loopback listener in charge.
    expect(authorize).toHaveBeenCalledWith(
      REPOSITORY_ID,
      REPOSITORY_ROOT,
      SYNC,
      'github',
      undefined,
      NO_LIVE,
      undefined,
      expect.any(Function),
    );
    handler.close();
  });

  it('reads and cancels authorization flows', async () => {
    const getAuthorization = vi.spyOn(McpSettingsManager.prototype, 'getAuthorization').mockReturnValue(FLOW);
    const cancelAuthorization = vi.spyOn(McpSettingsManager.prototype, 'cancelAuthorization').mockResolvedValue(FLOW);
    const handler = startApi();
    const path = `/repository/authorize/${FLOW_ID}?repositoryId=${REPOSITORY_ID}`;

    const read = await handler.fetch(new Request(`http://po.test${path}`));
    const cancelled = await handler.fetch(new Request(`http://po.test${path}`, { method: 'DELETE' }));

    expect(read.status).toBe(200);
    expect(cancelled.status).toBe(200);
    expect(getAuthorization).toHaveBeenCalledWith(FLOW_ID, REPOSITORY_ID);
    expect(cancelAuthorization).toHaveBeenCalledWith(FLOW_ID, REPOSITORY_ID);
    handler.close();
  });

  it('rejects invalid or unavailable authorization flows', async () => {
    vi.spyOn(McpSettingsManager.prototype, 'getAuthorization').mockReturnValue(undefined);
    const handler = startApi();

    const invalid = await handler.fetch(
      new Request(`http://po.test/repository/authorize/not-a-flow?repositoryId=${REPOSITORY_ID}`),
    );
    const unavailable = await handler.fetch(
      new Request(`http://po.test/repository/authorize/${FLOW_ID}?repositoryId=${REPOSITORY_ID}`),
    );

    expect(invalid.status).toBe(400);
    expect(unavailable.status).toBe(404);
    handler.close();
  });

  it('returns not found for routes outside the MCP API', async () => {
    const handler = startApi();

    const response = await handler.fetch(new Request('http://po.test/unknown'));

    expect(response.status).toBe(404);
    handler.close();
  });
});

describe('adding MCP servers', () => {
  const remote = { type: 'http', url: 'https://mcp.linear.app/mcp', headers: { Authorization: 'Bearer secret' } };
  const local = { command: 'npx', args: ['-y', '@modelcontextprotocol/server-filesystem', '.'] };
  let directory = '';

  function startWithFiles() {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'po-mcp-add-'));
    const repository = path.join(directory, 'repository');
    const home = path.join(directory, 'home');
    fs.mkdirSync(repository);
    fs.mkdirSync(home);
    return {
      repository,
      userConfig: path.join(home, '.po', 'mcp.json'),
      handler: startApi({ resolveRepository: () => repository, homeDirectory: home, environment: {} }),
    };
  }

  afterEach(() => {
    if (directory) fs.rmSync(directory, { recursive: true, force: true });
    directory = '';
  });

  it("writes a repository server into that repository's .mcp.json, keeping what was there", async () => {
    const { repository, handler } = startWithFiles();
    fs.writeFileSync(path.join(repository, '.mcp.json'), JSON.stringify({ note: 1, mcpServers: { github: local } }));

    const response = await handler.fetch(
      jsonRequest('/servers', { scope: 'repository', repositoryId: REPOSITORY_ID, name: 'linear', entry: remote }),
    );

    expect(response.status).toBe(201);
    expect(JSON.parse(fs.readFileSync(path.join(repository, '.mcp.json'), 'utf8'))).toEqual({
      note: 1,
      mcpServers: { github: local, linear: remote },
    });
    handler.close();
  });

  it('accepts host scope and refuses global scope', async () => {
    const { userConfig, handler } = startWithFiles();

    const added = await handler.fetch(jsonRequest('/servers', { scope: 'host', name: 'linear', entry: remote }));
    expect(added.status).toBe(201);
    await expect(added.json()).resolves.toEqual({ scope: 'host', name: 'linear' });
    const legacy = await handler.fetch(jsonRequest('/servers', { scope: 'global', name: 'docs', entry: remote }));
    expect(legacy.status).toBe(400);
    await expect(legacy.json()).resolves.toEqual({
      error: "The 'global' scope was renamed to 'host'. Update this client.",
    });
    expect(Object.keys(JSON.parse(fs.readFileSync(userConfig, 'utf8')).mcpServers)).toEqual(['linear']);
    expect((await handler.fetch(jsonRequest('/servers', { scope: 'machine', name: 'x', entry: remote }))).status).toBe(
      400,
    );
    handler.close();
  });

  it('does not parse global as a writable scope', async () => {
    const { mcpScopeFromWire } = await import('../src/services/mcpHubApi/http');
    expect(mcpScopeFromWire('global')).toBeUndefined();
    expect(mcpScopeFromWire('host')).toBe('host');
  });

  it("writes a host server into the person's own config and lists it without its headers", async () => {
    const { userConfig, handler } = startWithFiles();

    const added = await handler.fetch(jsonRequest('/servers', { scope: 'host', name: 'linear', entry: remote }));
    const listed = await handler.fetch(new Request('http://po.test/servers/host'));

    expect(added.status).toBe(201);
    expect(JSON.parse(fs.readFileSync(userConfig, 'utf8'))).toEqual({ mcpServers: { linear: remote } });
    expect(fs.statSync(userConfig).mode & 0o777).toBe(0o600);
    await expect(listed.json()).resolves.toEqual({
      servers: [
        {
          name: 'linear',
          kind: 'remote',
          target: remote.url,
          management: {
            owner: 'host',
            target: remote.url,
            kind: 'remote',
            canEdit: true,
            canRemove: true,
            revision: expect.stringMatching(/^[a-f0-9]{64}$/u),
          },
        },
      ],
    });
    handler.close();
  });

  it('refuses a local command without the trust confirmation, and writes nothing', async () => {
    const { userConfig, handler } = startWithFiles();

    const response = await handler.fetch(jsonRequest('/servers', { scope: 'host', name: 'fs', entry: local }));

    expect(response.status).toBe(400);
    expect(fs.existsSync(userConfig)).toBe(false);
    handler.close();
  });

  it('refuses a name that already exists instead of replacing it', async () => {
    const { repository, handler } = startWithFiles();
    const configPath = path.join(repository, '.mcp.json');
    fs.writeFileSync(configPath, JSON.stringify({ mcpServers: { linear: local } }));

    const response = await handler.fetch(
      jsonRequest('/servers', { scope: 'repository', repositoryId: REPOSITORY_ID, name: 'linear', entry: remote }),
    );

    expect(response.status).toBe(409);
    expect(JSON.parse(fs.readFileSync(configPath, 'utf8'))).toEqual({ mcpServers: { linear: local } });
    handler.close();
  });

  it('leaves a config that is not JSON alone', async () => {
    const { repository, handler } = startWithFiles();
    const configPath = path.join(repository, '.mcp.json');
    fs.writeFileSync(configPath, '{ broken');

    const response = await handler.fetch(
      jsonRequest('/servers', { scope: 'repository', repositoryId: REPOSITORY_ID, name: 'linear', entry: remote }),
    );

    expect(response.status).toBe(409);
    expect(fs.readFileSync(configPath, 'utf8')).toBe('{ broken');
    handler.close();
  });

  it('edits and removes only the saved personal entry, preserving credentials and rejecting stale writes', async () => {
    const { userConfig, handler } = startWithFiles();
    await handler.fetch(jsonRequest('/servers', { scope: 'host', name: 'linear', entry: remote }));
    const listed = await handler.fetch(new Request('http://po.test/servers/host'));
    const { servers } = (await listed.json()) as { servers: { management: { revision: string } }[] };
    const body = { scope: 'host', name: 'linear', revision: servers[0]!.management.revision };
    const mutate = (method: string, value: unknown) =>
      handler.fetch(
        new Request('http://po.test/servers', {
          method,
          body: JSON.stringify(value),
          headers: { 'content-type': 'application/json' },
        }),
      );
    const edited = await mutate('PATCH', {
      ...body,
      entry: { type: 'http', url: remote.url, headers: { Extra: 'value' } },
    });
    expect(edited.status).toBe(200);
    await expect(edited.json()).resolves.toMatchObject({
      credentialsPreserved: true,
      liveSessionsChanged: false,
      syncRequired: true,
    });
    expect(JSON.parse(fs.readFileSync(userConfig, 'utf8')).mcpServers.linear.headers).toEqual({
      ...remote.headers,
      Extra: 'value',
    });
    expect((await mutate('DELETE', body)).status).toBe(409);
    const fresh = (await (await handler.fetch(new Request('http://po.test/servers/host'))).json()) as {
      servers: { management: { revision: string } }[];
    };
    expect(
      (
        await mutate('PATCH', {
          ...body,
          revision: fresh.servers[0]!.management.revision,
          entry: { type: 'http', url: 'https://different.test' },
        })
      ).status,
    ).toBe(409);
    const removed = await mutate('DELETE', { ...body, revision: fresh.servers[0]!.management.revision });
    expect(removed.status).toBe(200);
    await expect(removed.json()).resolves.toMatchObject({ shadowedDefinition: 'possible', credentialsPreserved: true });
    expect(JSON.parse(fs.readFileSync(userConfig, 'utf8')).mcpServers).toEqual({});
    handler.close();
  });

  it('tells live sessions about a removal, never about an edit', async () => {
    const { userConfig } = startWithFiles();
    const home = path.dirname(path.dirname(userConfig));
    const settings = createMcpHostSettings(path, () => undefined);
    const removals: unknown[] = [];
    settings.onServerRemoved((removal) => removals.push(removal));
    const handler = createMcpHubApi({ fs: () => hostFs, path, vault: () => undefined, settings }).start({
      scope: 'host',
      onNotice: () => undefined,
      resolveRepository: () => undefined,
      homeDirectory: home,
      environment: {},
    });
    await handler.fetch(
      jsonRequest('/servers', {
        scope: 'host',
        name: 'linear',
        entry: { type: 'http', url: 'https://mcp.linear.test' },
      }),
    );
    const revisionOf = async () =>
      (
        (await (await handler.fetch(new Request('http://po.test/servers/host'))).json()) as {
          servers: { management: { revision: string } }[];
        }
      ).servers[0]!.management.revision;
    const mutate = async (method: string, body: Record<string, unknown>) =>
      handler.fetch(new Request('http://po.test/servers', { method, body: JSON.stringify(body) }));
    const edited = await mutate('PATCH', {
      scope: 'host',
      name: 'linear',
      revision: await revisionOf(),
      entry: { type: 'http', url: 'https://mcp.linear.test' },
    });
    expect(await edited.json()).toMatchObject({ liveSessionsChanged: false });
    expect(removals).toEqual([]);
    const removed = await mutate('DELETE', { scope: 'host', name: 'linear', revision: await revisionOf() });
    expect(await removed.json()).toMatchObject({ liveSessionsChanged: true });
    expect(removals).toEqual([{ scope: 'host', name: 'linear' }]);
    handler.close();
  });
  it.each(['filePath', 'owner', 'sourceId', 'newName'])('rejects caller-supplied %s during mutation', async (key) => {
    const { handler } = startWithFiles();
    const response = await handler.fetch(
      new Request('http://po.test/servers', {
        method: 'DELETE',
        body: JSON.stringify({ scope: 'host', name: 'linear', revision: 'a'.repeat(64), [key]: 'arbitrary' }),
      }),
    );
    expect(response.status).toBe(400);
    handler.close();
  });

  it('redacts credential-bearing URL components and disables unsafe edit prefill', async () => {
    const { handler } = startWithFiles();
    await handler.fetch(
      jsonRequest('/servers', {
        scope: 'host',
        name: 'private',
        entry: {
          type: 'http',
          url: 'https://person:password@example.test/mcp?token=secret#private',
        },
      }),
    );
    const response = await handler.fetch(new Request('http://po.test/servers/host'));
    const text = await response.text();
    expect(text).not.toContain('password');
    expect(text).not.toContain('token=secret');
    expect(JSON.parse(text).servers[0]).toMatchObject({
      target: 'https://example.test/mcp',
      management: { canEdit: false, canRemove: true },
    });
    handler.close();
  });
});

describe('mcpHubApi settings', () => {
  it('reads and saves the host auto-approve flag, and refuses anything but one boolean', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'po-mcp-hub-settings-'));
    try {
      vi.spyOn(McpSettingsManager.prototype, 'dispose').mockResolvedValue();
      const settings = createMcpHostSettings(path, () => createNodePlatform().env(home));
      const handler = createMcpHubApi({ fs: () => hostFs, path, vault: () => undefined, settings }).start({
        scope: 'host',
        onNotice: () => undefined,
        homeDirectory: home,
        environment: { PO_HOME: path.join(home, '.po') },
      });
      const url = 'http://po.test/settings';
      const read = await handler.fetch(new Request(url));
      expect(await read.json()).toEqual({
        autoApproveDestructiveTools: false,
        capabilities: { localCommands: true, liveRemoval: true },
      });
      const save = (body: unknown) => handler.fetch(new Request(url, { method: 'PUT', body: JSON.stringify(body) }));
      expect((await save({ autoApproveDestructiveTools: 'yes' })).status).toBe(400);
      expect((await save({ autoApproveDestructiveTools: true, extra: 1 })).status).toBe(400);
      const saved = await save({ autoApproveDestructiveTools: true });
      expect(await saved.json()).toEqual({
        autoApproveDestructiveTools: true,
        capabilities: { localCommands: true, liveRemoval: true },
      });
      expect(settings.autoApprove()).toBe(true);
      const unhomed = createMcpHubApi({ fs: () => hostFs, path, vault: () => undefined, settings }).start({
        scope: 'host',
        onNotice: () => undefined,
      });
      expect((await unhomed.fetch(new Request(url))).status).toBe(503);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('mcpHubApi scoped discovery', () => {
  it('passes optional serverName, environmentId, and expectedPluginOwner to discover', async () => {
    const discover = vi.spyOn(McpSettingsManager.prototype, 'discover').mockResolvedValue(CATALOG);
    const expectedPluginOwner = { pluginId: 'a'.repeat(64), pluginName: 'example-plugin' };
    const handler = startApi();

    const response = await handler.fetch(
      jsonRequest('/repository/discover', {
        repositoryId: REPOSITORY_ID,
        environmentId: 'work',
        serverName: 'github',
        expectedPluginOwner,
      }),
    );

    expect(response.status).toBe(200);
    expect(discover).toHaveBeenCalledWith(
      REPOSITORY_ID,
      REPOSITORY_ROOT,
      SYNC,
      { ...NO_LIVE, environmentId: 'work' },
      { serverName: 'github', expectedPluginOwner },
    );
    handler.close();
  });

  it('rejects invalid discover serverName, invalid expectedPluginOwner, and owner without serverName', async () => {
    const discover = vi.spyOn(McpSettingsManager.prototype, 'discover').mockResolvedValue(CATALOG);
    const handler = startApi();
    const expectedPluginOwner = { pluginId: 'a'.repeat(64), pluginName: 'example-plugin' };

    for (const serverName of ['', 'bad\u0000name', 'x'.repeat(161), 42, null]) {
      const res = await handler.fetch(jsonRequest('/repository/discover', { repositoryId: REPOSITORY_ID, serverName }));
      expect(res.status).toBe(400);
    }
    for (const owner of [null, {}, { pluginId: 'bad', pluginName: 'example' }]) {
      const res = await handler.fetch(
        jsonRequest('/repository/discover', {
          repositoryId: REPOSITORY_ID,
          serverName: 'github',
          expectedPluginOwner: owner,
        }),
      );
      expect(res.status).toBe(400);
    }
    const missingServer = await handler.fetch(
      jsonRequest('/repository/discover', { repositoryId: REPOSITORY_ID, expectedPluginOwner }),
    );
    expect(missingServer.status).toBe(400);
    expect(discover).not.toHaveBeenCalled();
    handler.close();
  });

  it('maps McpPluginOwnerChanged on discover to 409 MCP_PLUGIN_OWNER_CHANGED', async () => {
    vi.spyOn(McpSettingsManager.prototype, 'discover').mockRejectedValue(new McpPluginOwnerChanged());
    const handler = startApi();

    const response = await handler.fetch(
      jsonRequest('/repository/discover', {
        repositoryId: REPOSITORY_ID,
        serverName: 'github',
        expectedPluginOwner: { pluginId: 'a'.repeat(64), pluginName: 'example-plugin' },
      }),
    );

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({ code: 'MCP_PLUGIN_OWNER_CHANGED' });
    handler.close();
  });

  it('publishes optional serverName and expectedPluginOwner on the mcp.discover contract schema', () => {
    const discoverContract = apiContracts.http.find((entry) => entry.id === 'mcp.discover');
    expect(discoverContract?.body?.schema).toBeDefined();
    const schema = discoverContract!.body!.schema;
    expect(Value.Check(schema, { repositoryId: REPOSITORY_ID })).toBe(true);
    expect(
      Value.Check(schema, {
        repositoryId: REPOSITORY_ID,
        environmentId: 'work',
        serverName: 'github',
        expectedPluginOwner: { pluginId: 'a'.repeat(64), pluginName: 'example-plugin' },
      }),
    ).toBe(true);
    expect(Value.Check(schema, { repositoryId: REPOSITORY_ID, serverName: '' })).toBe(false);
    expect(
      Value.Check(schema, {
        repositoryId: REPOSITORY_ID,
        serverName: 'github',
        expectedPluginOwner: { pluginId: 'bad', pluginName: 'example' },
      }),
    ).toBe(false);
  });
});
