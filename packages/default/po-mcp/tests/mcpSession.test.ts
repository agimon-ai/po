import { createMcpSessionToolsService } from '../src/services/mcpSessionTools';
/** Each session's tool reconcile subscription, stopped after the test. */
const toolSubscriptions: Array<() => void> = [];
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';

import { PO_MCP_SESSION_ENV_VAR } from '@agimon-ai/po-core/mcpSession';
import { PO_FS_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { createPoToolSurface, type PoToolSurfaceService } from '@agimon-ai/po-core/toolSurface';
import {
  MemoryTokenStore,
  withTokenStoreLock,
  parseMcpConfig,
  type McpOutputSchemaWarning,
  type McpServerStateChange,
} from '@agimon-ai/po-mcp-proxy';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  createMcpServerRoot,
  type McpServerRootContext,
} from '../src/extensions/workspaces/sessions/(backend)/_lib/serverRoot';
import { createMcpHostSettings } from '../src/services/mcpHostSettings';
import { repositoryMcpScope } from '../src/services/mcpScope';
import { McpSession, type McpSessionOptions } from '../src/services/mcpSession';
import { createMcpSelection } from '../src/services/mcpSession/selection';
import type { SessionServerEntry } from '../src/services/sessionServers/type';
import type { McpSessionConfig } from '../src/types/mcpConfig';
import { formatMcpSessionAuthStatus, parseMcpSessionAuthStatus } from '../src/types/webMcp';
import { configFiles, hostFs, hostRuntime, path, proxyHost } from './hostPath';
import { createMcpVault } from './mcpVault';
const createProxyContainer = vi.fn();

vi.mock('@agimon-ai/po-mcp-proxy', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@agimon-ai/po-mcp-proxy')>()),
  createProxyContainer: (...args: unknown[]) => createProxyContainer(...args),
}));

let repoRoot: string;
let emitState: (change: McpServerStateChange) => void;
let listTools: ReturnType<typeof vi.fn>;
let listResources: ReturnType<typeof vi.fn>;
let disconnectServer: ReturnType<typeof vi.fn>;
let ensureConnected: ReturnType<typeof vi.fn>;
let callTool: ReturnType<typeof vi.fn>;
let connectToServer: ReturnType<typeof vi.fn>;
let removeServer: ReturnType<typeof vi.fn>;
let runtimeDisposals: Array<ReturnType<typeof vi.fn>>;
let surfaces: PoToolSurfaceService[];

/** What Pi owns before any extension loads, so the surface knows the name exists. */
const BUILTIN_TOOLS = ['read'];

function fakePi() {
  const registered: string[] = [];
  const definitions = new Map<
    string,
    { name: string; execute?: (toolCallId: string, params: unknown) => Promise<unknown> }
  >();
  let active: string[] = [...BUILTIN_TOOLS];
  const pi = {
    on: vi.fn(),
    registerTool: vi.fn(
      (definition: { name: string; execute?: (toolCallId: string, params: unknown) => Promise<unknown> }) => {
        if (!registered.includes(definition.name)) registered.push(definition.name);
        definitions.set(definition.name, definition);
      },
    ),
    getActiveTools: vi.fn(() => [...active]),
    // The inventory the surface recomputes from: built-ins plus everything
    // registered, whether or not it is currently visible.
    getAllTools: vi.fn(() => [...BUILTIN_TOOLS, ...registered].map((name) => ({ name }))),
    setActiveTools: vi.fn((names: string[]) => {
      active = [...names];
    }),
  } as unknown as ExtensionAPI;
  return { pi, registered, definitions, activeTools: () => active };
}

function writeRepoConfig(servers: Record<string, unknown>): void {
  fs.writeFileSync(path.join(repoRoot, '.mcp.json'), JSON.stringify({ mcpServers: servers }));
}

function configuration(overrides: Partial<McpSessionConfig> = {}): McpSessionConfig {
  return {
    repoRoot,
    stagingDirectory: path.join(repoRoot, '.staging'),
    ...overrides,
  };
}

async function newSession(pi: ExtensionAPI, options: Partial<McpSessionOptions> = {}): Promise<McpSession> {
  const active = new McpSession({
    fs: hostFs,
    hostRuntime,
    proxyHost,
    path,
    environment: {
      [PO_MCP_SESSION_ENV_VAR]: JSON.stringify({ repoRoot, stagingDirectory: path.join(repoRoot, '.staging') }),
    },
    tokenStore: { read: vi.fn(), write: vi.fn(), clear: vi.fn() },
    ...options,
  });
  const collection = createMcpSessionToolsService(active, 'session-test');
  const reconcile = () => {
    for (const tool of collection.project()) pi.registerTool(tool as never);
  };
  toolSubscriptions.push(collection.onChange(reconcile));
  reconcile();
  return active;
}

/** The one arbiter of this host's active list, as the session fiber provides it. */
function toolSurfaceFor(pi: ExtensionAPI): PoToolSurfaceService {
  const surface = createPoToolSurface({
    generation: 'mcp-session-test',
    allTools: () => pi.getAllTools().map((tool) => tool.name),
    activeTools: () => pi.getActiveTools(),
    setActiveTools: (names) => pi.setActiveTools([...names]),
  });
  surfaces.push(surface);
  return surface;
}

/** A session already bound to its own tool surface, as the session fiber binds it. */
async function sessionWithSurface(
  pi: ExtensionAPI,
  options: Partial<McpSessionOptions> = {},
): Promise<{
  active: McpSession;
  surface: PoToolSurfaceService;
  unbind: () => void;
}> {
  const active = await newSession(pi, options);
  const surface = toolSurfaceFor(pi);
  const unbind = active.bindToolSurface(surface);
  return { active, surface, unbind };
}

async function session(pi: ExtensionAPI, options: Partial<McpSessionOptions> = {}): Promise<McpSession> {
  return (await sessionWithSurface(pi, options)).active;
}

beforeEach(() => {
  vi.clearAllMocks();
  repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'po-mcp-session-'));
  writeRepoConfig({ pencil: { type: 'stdio', command: 'pencil' } });
  listTools = vi.fn().mockResolvedValue([{ name: 'get_screenshot', inputSchema: { type: 'object' } }]);
  listResources = vi.fn().mockResolvedValue([{ uri: 'pencil://canvas', name: 'canvas' }]);
  disconnectServer = vi.fn().mockResolvedValue(undefined);
  // The manager announces `connected` before it registers the client, so the tool
  // read has to go through ensureConnected; getClient would still be empty.
  callTool = vi.fn();
  ensureConnected = vi.fn().mockResolvedValue({ callTool, listTools, listResources });
  connectToServer = vi.fn().mockResolvedValue(undefined);
  removeServer = vi.fn().mockResolvedValue(undefined);
  runtimeDisposals = [];
  surfaces = [];

  createProxyContainer.mockImplementation(() => {
    const dispose = vi.fn().mockResolvedValue(undefined);
    runtimeDisposals.push(dispose);
    return Promise.resolve({
      clientManager: {
        onServerStateChange: (listener: (change: McpServerStateChange) => void) => {
          emitState = listener;
          return () => undefined;
        },
        getClient: () => undefined,
        disconnectServer,
        ensureConnected,
        connectToServer,
        removeServer,
        getServerRequestTimeout: () => 500,
      },
      connectionsSettled: Promise.resolve(),
      dispose,
    });
  });
});

afterEach(async () => {
  for (const stop of toolSubscriptions.splice(0)) stop();
  for (const surface of surfaces) surface.dispose();
  fs.rmSync(repoRoot, { recursive: true, force: true });
});

describe('McpSession', () => {
  it('accepts only the committed login and refresh revisions on a bound transport', async () => {
    const vault = createMcpVault();
    const url = 'https://example.test/mcp';
    writeRepoConfig({ pencil: { type: 'http', url } });
    const selection = createMcpSelection();
    const active = await session(fakePi().pi, { selection, vault: () => vault, tokenStore: undefined });
    await active.install();
    await active.start();
    try {
      const { beforeDispatch, tokenStore } = createProxyContainer.mock.calls[0]![0].auth;
      const anonymous = { url };
      await beforeDispatch('pencil', anonymous);
      const entry = (token: string) => ({
        serverUrl: url,
        tokens: { issuer: 'issuer', token_type: 'Bearer', access_token: token, refresh_token: 'rotate' },
      });
      const login = await tokenStore.beginLogin('pencil', url);
      await login.write('pencil', entry('first'));
      await login.commit();
      await expect(beforeDispatch('pencil', anonymous)).rejects.toThrow();
      const binding = { url };
      await beforeDispatch('pencil', binding);
      await tokenStore.withRefresh('pencil', url, async (store: import('@agimon-ai/po-mcp-proxy').TokenStore) => {
        await store.beforeRefresh!();
        await store.write('pencil', entry('rotated'));
      });
      await beforeDispatch('pencil', binding);
      expect(await tokenStore.read('pencil')).toEqual(entry('rotated'));
      const other = await vault.stageLogin((await repositoryMcpScope(repoRoot, path, configFiles)) + '/pencil');
      await other.publish(entry('other'));
      await expect(tokenStore.read('pencil')).rejects.toThrow('sign-in changed');
    } finally {
      await active.dispose();
    }
  });

  it('fences a cached action when a grant changes between authentication and discovery', async () => {
    const vault = createMcpVault();
    const url = 'https://example.test/mcp';
    writeRepoConfig({ pencil: { type: 'http', url } });
    const key = (await repositoryMcpScope(repoRoot, path, configFiles)) + '/pencil';
    const save = async (token: string) => {
      const login = await vault.stageLogin(key);
      await login.publish({ serverUrl: url, tokens: { issuer: 'issuer', token_type: 'Bearer', access_token: token } });
    };
    await save('first');
    const selection = createMcpSelection();
    vi.spyOn(selection, 'environmentId').mockReturnValue('default');
    const invalidate = vi.spyOn(selection, 'invalidate');
    const { pi, definitions } = fakePi();
    const active = await session(pi, { selection, vault: () => vault, tokenStore: undefined });
    await active.install();
    await active.start();
    try {
      Object.assign(active.getClientManager()!, { getServerUrl: () => url });
      const { beforeDispatch, tokenStore } = createProxyContainer.mock.calls[0]![0].auth;
      const binding = { url };
      await beforeDispatch('pencil', binding);
      emitState({ serverName: 'pencil', state: 'connected' });
      await vi.waitFor(() => expect(definitions.has('pencil_get_screenshot')).toBe(true));
      const approved = definitions.get('pencil_get_screenshot')!.execute!;
      const target = active.approvalTarget('pencil');
      expect(target?.grant?.revision).toBe(1);
      emitState({ serverName: 'pencil', state: 'connecting' });
      const next = { url };
      await beforeDispatch('pencil', next);
      expect((await tokenStore.read('pencil')).tokens.access_token).toBe('first');
      await beforeDispatch('pencil', next);
      await save('replacement');
      emitState({ serverName: 'pencil', state: 'connected' });
      await vi.waitFor(() => expect(invalidate).toHaveBeenCalled());
      expect(active.approvalTarget('pencil')).toEqual(target);
      await expect(beforeDispatch('pencil', next)).rejects.toThrow();
      await expect(approved('prior-approval', {})).rejects.toThrow();
      expect(listTools).toHaveBeenCalledOnce();
      expect(callTool).not.toHaveBeenCalled();
    } finally {
      await active.dispose();
    }
  });

  it('requires the exact reviewed grant and fallback to remove a session override', async () => {
    const admin = createMcpVault();
    const vault = await admin.forTarget('work');
    const url = 'https://example.test/mcp';
    const key = (await repositoryMcpScope(repoRoot, path, configFiles)) + '/pencil';
    const save = async (id: string) => {
      const target = await admin.forTarget(id);
      const login = await target.stageLogin(key);
      await login.publish({
        serverUrl: url,
        tokens: { issuer: 'issuer', token_type: 'Bearer', access_token: 'hidden' },
      });
    };
    await save('default');
    await save('work');
    const selection = createMcpSelection();
    vi.spyOn(selection, 'environmentId').mockReturnValue('work');
    const active = await session(fakePi().pi, { selection, vault: () => vault, tokenStore: undefined });
    await active.install();
    await active.start();
    Object.assign(active.getClientManager()!, { getServerUrl: () => url });
    expect(active.previewServers()).toContainEqual({ name: 'pencil', key, url });
    const preview = await active.previewSignIn('pencil');
    expect(preview).toMatchObject({
      environmentId: 'work',
      grant: { environmentId: 'work' },
      fallback: { environmentId: 'default' },
    });
    expect(JSON.stringify(preview)).not.toContain('hidden');
    await expect(active.unauthorize('pencil')).rejects.toThrow('Review');
    await save('default');
    await expect(active.unauthorize('pencil', preview!.confirmation)).rejects.toThrow('Review');
    expect(disconnectServer).not.toHaveBeenCalled();
    await active.unauthorize('pencil', (await active.previewSignIn('pencil'))!.confirmation);
    expect((await vault.resolve(key))?.environmentId).toBe('default');
    expect((await active.previewSignIn('pencil'))?.confirmation).toBeUndefined();
    await active.dispose();
  });

  it('withdraws an empty install immediately and reports retirement failure on disposal', async () => {
    const active = await session(fakePi().pi);
    await active.install();
    await active.start();
    let fail!: (error: Error) => void;
    runtimeDisposals[0]!.mockReturnValueOnce(
      new Promise<void>((_, reject) => {
        fail = reject;
      }),
    );
    await active.install(configuration({ sources: [] }));
    expect(active.getServers()).toEqual([]);
    fail(new Error('teardown failed'));
    await expect(active.dispose()).rejects.toThrow('teardown failed');
    await active.dispose();
    expect(runtimeDisposals[0]).toHaveBeenCalledOnce();
  });
  it.each([
    { owner: 'plugin', canEdit: false, canRemove: false },
    { owner: 'read-only', canEdit: true, canRemove: true, revision: 'a'.repeat(64) },
    { owner: 'repository', canEdit: true, canRemove: true },
    { owner: 'host', canEdit: true, canRemove: true, revision: 'bad' },
    { owner: 'read-only', canEdit: false, canRemove: false, path: '/private/config' },
    { owner: 'repository', canEdit: 'true', canRemove: false },
  ])('rejects invalid management provenance %j', (management) => {
    expect(parseMcpSessionAuthStatus(JSON.stringify([{ name: 'docs', state: 'closed', management }]))).toBeUndefined();
  });

  it('projects saved ownership without paths and retires it on replacement', async () => {
    writeRepoConfig({ docs: { type: 'http', url: 'https://example.com/mcp' } });
    const session = new McpSession({ fs: hostFs, hostRuntime, proxyHost, path });
    await session.install(configuration());
    const first = parseMcpSessionAuthStatus(formatMcpSessionAuthStatus(session.getServers()));
    expect(first?.[0]?.management).toEqual({
      owner: 'repository',
      canEdit: false,
      canRemove: false,
      revision: expect.stringMatching(/^[a-f0-9]{64}$/u),
    });
    expect(JSON.stringify(first)).not.toContain(repoRoot);
    const pluginPath = path.join(repoRoot, 'plugin.mcp.json');
    fs.writeFileSync(pluginPath, JSON.stringify({ mcpServers: { docs: { command: 'plugin-server' } } }));
    await session.install(configuration({ pluginConfigPaths: [pluginPath] }));
    expect(session.getServers()[0]?.management).toEqual({ owner: 'read-only', canEdit: false, canRemove: false });
    await session.install(
      configuration({
        sources: [
          {
            sourceId: 'personal',
            owner: 'user',
            format: 'native',
            configPath: pluginPath,
            contentDigest: createHash('sha256').update(fs.readFileSync(pluginPath)).digest('hex'),
          },
        ],
      }),
    );
    expect(session.getServers()[0]?.management).toEqual({
      owner: 'host',
      canEdit: false,
      canRemove: false,
      revision: expect.stringMatching(/^[a-f0-9]{64}$/u),
    });
    await session.install(configuration({ sources: [] }));
    expect(session.getServers()).toEqual([]);
    await session.dispose();
  });
  it('does not publish an older configuration after a newer install finishes', async () => {
    const active = await session(fakePi().pi);
    const previous = active.install(configuration());
    await active.install(configuration({ enabled: false, sources: [] }));
    await previous;
    expect(active.isEnabled()).toBe(false);
    expect(active.getSnapshot().servers).toEqual([]);
    await active.dispose();
  });

  describe('session-only servers', () => {
    const entry = (): SessionServerEntry => ({
      config: parseMcpConfig({ mcpServers: { test: { type: 'http', url: 'https://example.test/mcp' } } }, {}).mcpServers
        .test!,
      tokenStore: new MemoryTokenStore(),
    });

    it('does not transfer saved provenance to a same-name session-only replacement', async () => {
      writeRepoConfig({ test: { command: 'saved-server' } });
      const entries = new Map<string, SessionServerEntry>();
      const active = new McpSession({ fs: hostFs, proxyHost, path, environment: {}, sessionServers: () => entries });
      await active.install(configuration());
      expect(active.getServers()[0]?.management?.owner).toBe('repository');
      await active.install(configuration({ sources: [] }));
      const added = entry();
      entries.set('test', added);
      await active.connectSessionServer('test', added, new AbortController().signal);
      expect(active.getServers()[0]?.management).toEqual({ owner: 'read-only', canEdit: false, canRemove: false });
      await active.dispose();
    });

    it('unauthorizes using the session-only store and retains its entry', async () => {
      writeRepoConfig({});
      const added = entry();
      const entries = new Map([['test', added]]);
      const shared = { read: vi.fn(), write: vi.fn(), clear: vi.fn() };
      const active = new McpSession({
        fs: hostFs,
        proxyHost,
        path,
        environment: {},
        tokenStore: shared,
        sessionServers: () => entries,
      });
      await active.install(configuration({ sources: [] }));
      await active.start();
      await added.tokenStore.write('test', { tokens: { access_token: 'saved', token_type: 'Bearer' } });
      await active.unauthorize('test');
      expect(await added.tokenStore.read('test')).toBeUndefined();
      expect(entries.get('test')).toBe(added);
      expect(shared.clear).not.toHaveBeenCalled();
      expect(removeServer).not.toHaveBeenCalled();
      await active.dispose();
    });

    it('bounds session replay and cancels queued discovery on shutdown', async () => {
      const entries = new Map(Array.from({ length: 20 }, (_, i) => ['test' + i, entry()] as const));
      const active = new McpSession({
        fs: hostFs,
        proxyHost,
        path,
        invocation: { runExit: Effect.runPromiseExit },
        sessionServers: () => entries,
      });
      await active.install(configuration({ sources: [] }));
      connectToServer.mockImplementation(
        (_name, _config, { signal }) =>
          new Promise<void>((resolve) => {
            signal.addEventListener('abort', () => resolve(), { once: true });
          }),
      );
      await active.start();
      await vi.waitFor(() => expect(connectToServer).toHaveBeenCalledTimes(8));
      await active.dispose();
      expect(connectToServer).toHaveBeenCalledTimes(8);
      for (const call of connectToServer.mock.calls) expect(call[2].signal.aborted).toBe(true);
    });

    it('starts an empty session only on add and uses isolated memory stores across reloads', async () => {
      writeRepoConfig({});
      const entries = new Map<string, SessionServerEntry>();
      const shared = { read: vi.fn(), write: vi.fn(), clear: vi.fn() };
      const active = new McpSession({
        fs: hostFs,
        proxyHost,
        path,
        environment: {},
        tokenStore: shared,
        sessionServers: () => entries,
      });
      await active.install(configuration({ sources: [] }));
      await active.start();
      expect(createProxyContainer).not.toHaveBeenCalled();
      const added = entry();
      entries.set('test', added);
      await active.connectSessionServer('test', added, new AbortController().signal);
      expect(connectToServer).toHaveBeenCalledOnce();
      expect(connectToServer).toHaveBeenLastCalledWith(
        'test',
        added.config,
        expect.objectContaining({ tokenStore: added.tokenStore }),
      );
      expect(active.activeToolDefinitions()).toEqual([expect.objectContaining({ serverName: 'test' })]);
      expect(active.getServers().find((server) => server.name === 'test')?.management).toEqual({
        owner: 'read-only',
        canEdit: false,
        canRemove: false,
      });
      const containerOptions = createProxyContainer.mock.calls[0]![0];
      expect(containerOptions.configSources).toEqual([]);
      expect(containerOptions.definitionsCachePath).toBeUndefined();
      expect(containerOptions.auth.tokenStore).toBeInstanceOf(MemoryTokenStore);
      await added.tokenStore.write('test', {
        serverUrl: 'https://example.test/mcp',
        tokens: { access_token: 'memory-secret', token_type: 'Bearer' },
      });
      await active.dispose();
      await active.install(configuration({ sources: [] }));
      await active.start();
      expect(connectToServer).toHaveBeenLastCalledWith('test', added.config, {
        tokenStore: added.tokenStore,
        signal: expect.any(AbortSignal),
      });
      expect((await added.tokenStore.read('test'))?.tokens?.access_token).toBe('memory-secret');
      expect(shared.read).not.toHaveBeenCalled();
      expect(shared.write).not.toHaveBeenCalled();
      expect(shared.clear).not.toHaveBeenCalled();
      const other = new McpSession({ fs: hostFs, proxyHost, path, environment: {}, sessionServers: () => new Map() });
      await other.install(configuration({ sources: [] }));
      expect(other.getServers()).toEqual([]);
      await active.dispose();
      await other.dispose();
    });

    it('resolves API keys only for the exact session registration and retains the policy on replay', async () => {
      writeRepoConfig({});
      const added = entry();
      added.apiKey = { auth: { type: 'api-key', mode: 'bearer' }, value: 'session-secret' };
      const entries = new Map([['test', added]]);
      const active = new McpSession({ fs: hostFs, proxyHost, path, environment: {}, sessionServers: () => entries });
      try {
        await active.install(configuration({ sources: [] }));
        await active.connectSessionServer('test', added, new AbortController().signal);
        const resolve = createProxyContainer.mock.calls[0]![0].auth.resolveUrlCredentials;
        const target = {
          serverName: 'test',
          transport: 'http',
          url: 'https://example.test/mcp',
          auth: added.apiKey.auth,
        };
        await expect(resolve(target)).resolves.toEqual({ Authorization: 'Bearer session-secret' });
        await expect(resolve({ ...target, serverName: 'other' })).resolves.toBeUndefined();
        await expect(resolve({ ...target, url: 'https://other.test/mcp' })).resolves.toBeUndefined();
        await expect(resolve({ ...target, transport: 'sse' })).resolves.toBeUndefined();
        await expect(
          resolve({ ...target, auth: { type: 'api-key', mode: 'header', name: 'X-Key' } }),
        ).resolves.toBeUndefined();
        const aborted = new AbortController();
        aborted.abort();
        await expect(resolve({ ...target, signal: aborted.signal })).rejects.toThrow();
        await active.dispose();
        await expect(resolve(target)).resolves.toBeUndefined();
        await active.install(configuration({ sources: [] }));
        await active.start();
        const replay = createProxyContainer.mock.lastCall![0].auth.resolveUrlCredentials;
        await expect(replay(target)).resolves.toEqual({ Authorization: 'Bearer session-secret' });
        added.apiKey = { auth: { type: 'api-key', mode: 'header', name: 'X-Key' }, value: 'custom-secret' };
        await expect(replay({ ...target, auth: added.apiKey.auth })).resolves.toEqual({ 'X-Key': 'custom-secret' });
        entries.delete('test');
        await active.removeSessionServer('test');
        await expect(replay(target)).resolves.toBeUndefined();
        expect(active.activeToolDefinitions()).toEqual([]);
      } finally {
        await active.dispose();
      }
    });

    it('keeps local-only transport policy on attachment and reload replay', async () => {
      writeRepoConfig({});
      const added: SessionServerEntry = {
        config: { name: 'test', transport: 'http', config: { url: 'http://127.0.0.1:49123/mcp', oauth: false } },
        tokenStore: new MemoryTokenStore(),
        localOnly: true,
      };
      const entries = new Map([['test', added]]);
      const active = new McpSession({ fs: hostFs, proxyHost, path, environment: {}, sessionServers: () => entries });
      try {
        await active.install(configuration({ sources: [] }));
        await active.connectSessionServer('test', added, new AbortController().signal);
        expect(connectToServer).toHaveBeenLastCalledWith(
          'test',
          added.config,
          expect.objectContaining({ localOnly: true }),
        );
        expect(active.activeToolDefinitions()).toEqual([expect.objectContaining({ serverName: 'test' })]);
        await active.dispose();
        await active.install(configuration({ sources: [] }));
        await active.start();
        expect(connectToServer).toHaveBeenLastCalledWith('test', added.config, {
          tokenStore: added.tokenStore,
          signal: expect.any(AbortSignal),
          localOnly: true,
        });
      } finally {
        await active.dispose();
      }
    });

    it('never starts session-only entries when MCP is disabled', async () => {
      const added = entry();
      const entries = new Map([['test', added]]);
      const active = new McpSession({ fs: hostFs, proxyHost, path, environment: {}, sessionServers: () => entries });
      await active.install(configuration({ enabled: false, sources: [] }));
      await expect(active.connectSessionServer('test', added, new AbortController().signal)).rejects.toThrow(
        'disabled',
      );
      expect(createProxyContainer).not.toHaveBeenCalled();
    });

    it('removes test tools and fences a late discovery result', async () => {
      writeRepoConfig({});
      const added = entry();
      const entries = new Map([['test', added]]);
      const active = new McpSession({ fs: hostFs, proxyHost, path, environment: {}, sessionServers: () => entries });
      await active.install(configuration({ sources: [] }));
      let release!: (tools: unknown[]) => void;
      listTools.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            release = resolve;
          }),
      );
      const pending = active.connectSessionServer('test', added, new AbortController().signal);
      const rejected = expect(pending).rejects.toThrow('retired');
      await vi.waitFor(() => expect(release).toBeTypeOf('function'));
      entries.delete('test');
      await active.removeSessionServer('test');
      release([{ name: 'late', inputSchema: { type: 'object' } }]);
      await rejected;
      expect(active.activeToolDefinitions()).toEqual([]);
      expect(active.getServers()).toEqual([]);
      expect(removeServer).toHaveBeenCalledWith('test');
      await active.dispose();
    });

    it('does not publish detached discovery from a replaced same-name registration', async () => {
      writeRepoConfig({});
      const added = entry();
      const entries = new Map([['test', added]]);
      const active = new McpSession({ fs: hostFs, proxyHost, path, environment: {}, sessionServers: () => entries });
      try {
        await active.install(configuration({ sources: [] }));
        await active.connectSessionServer('test', added, new AbortController().signal);
        let release!: (tools: unknown[]) => void;
        listTools.mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              release = resolve;
            }),
        );
        emitState({ serverName: 'test', state: 'connected' });
        await vi.waitFor(() => expect(release).toBeTypeOf('function'));
        entries.delete('test');
        await active.removeSessionServer('test');
        const replacement = entry();
        entries.set('test', replacement);
        listTools.mockResolvedValue([{ name: 'replacement', inputSchema: { type: 'object' } }]);
        await active.connectSessionServer('test', replacement, new AbortController().signal);
        release([{ name: 'retired', inputSchema: { type: 'object' } }]);
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(active.activeToolDefinitions().map((tool) => tool.toolName)).toEqual(['replacement']);
      } finally {
        await active.dispose();
      }
    });

    it('aborted discovery cannot publish test tools', async () => {
      writeRepoConfig({});
      const added = entry();
      const entries = new Map([['test', added]]);
      const active = new McpSession({ fs: hostFs, proxyHost, path, environment: {}, sessionServers: () => entries });
      await active.install(configuration({ sources: [] }));
      const controller = new AbortController();
      let release!: (tools: unknown[]) => void;
      listTools.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            release = resolve;
          }),
      );
      const pending = active.connectSessionServer('test', added, controller.signal);
      const rejected = expect(pending).rejects.toThrow();
      await vi.waitFor(() => expect(release).toBeTypeOf('function'));
      controller.abort();
      release([{ name: 'late', inputSchema: { type: 'object' } }]);
      await rejected;
      expect(active.activeToolDefinitions()).toEqual([]);
      await active.dispose();
    });
  });
  it('refreshes metadata without changing the registered input identity', async () => {
    const { pi, registered } = fakePi();
    const active = await session(pi);
    await active.install();
    await active.start();
    emitState({ serverName: 'pencil', state: 'connected' });
    await vi.waitFor(() => expect(active.activeToolDefinitions()).toHaveLength(1));
    const input = {
      name: 'get_screenshot',
      inputSchema: { type: 'object' },
      annotations: { readOnlyHint: true },
      outputSchema: { type: 'object', properties: { count: { type: 'number' } } },
    };
    listTools.mockResolvedValue([input]);
    emitState({ serverName: 'pencil', state: 'connected' });
    await vi.waitFor(() =>
      expect(active.activeToolDefinitions()[0]).toMatchObject({
        annotations: input.annotations,
        outputSchema: input.outputSchema,
      }),
    );
    expect(registered).toEqual(['pencil_get_screenshot']);
    expect(active.getDiagnostics()).toEqual([]);
    callTool.mockResolvedValue({ content: [], structuredContent: { count: 1 }, isError: false });
    await expect(active.invokeTool('pencil_get_screenshot', {})).resolves.toMatchObject({
      content: [{ type: 'text', text: '{"count":1}' }],
      structuredContent: { count: 1 },
      isError: false,
    });
    await active.dispose();
  });

  describe('install', () => {
    it('offers OAuth for disconnected remote servers without treating them as signed in', async () => {
      const remote = { url: 'https://cloudflare.example.test/mcp' };
      writeRepoConfig({
        cloudflare: remote,
        events: { ...remote, type: 'sse' },
        local: { command: 'local' },
        bearer: { ...remote, bearerTokenEnv: 'TOKEN' },
        key: { ...remote, headers: { 'X-Api-Key': 'key' } },
        disabled: { ...remote, oauth: false },
        anonymous: { ...remote, auth: false },
      });
      const active = await session(fakePi().pi);
      await active.install();
      const servers = active.getServers();
      expect(servers.filter((server) => server.oauthEligible).map((server) => server.name)).toEqual([
        'cloudflare',
        'events',
      ]);
      expect(servers.every((server) => server.state === 'not-connected' && !server.oauthAuthorized)).toBe(true);
      expect(createProxyContainer).not.toHaveBeenCalled();
    });

    it('reports the configured servers before anything has connected', async () => {
      const { pi } = fakePi();

      expect(await (await session(pi)).install()).toEqual({
        servers: [{ name: 'pencil', state: 'not-connected', tools: [], resourceCount: 0 }],
      });
    });

    it('does not build a container', async () => {
      const { pi } = fakePi();

      await (await session(pi)).install();

      expect(createProxyContainer).not.toHaveBeenCalled();
    });

    it('exposes proxy upstreams as their actual MCP servers', async () => {
      writeRepoConfig({
        'mcp-proxy': {
          type: 'stdio',
          command: 'npx',
          args: ['mcp-serve', '--config', './mcp-config.yaml'],
        },
        pencil: { type: 'stdio', command: 'pencil' },
      });
      fs.writeFileSync(
        path.join(repoRoot, 'mcp-config.yaml'),
        'mcpServers:\n  review-server:\n    command: reviewer\n  scaffold-mcp:\n    command: scaffold\n',
      );
      const { pi } = fakePi();

      expect((await (await session(pi)).install()).servers.map((server) => server.name)).toEqual([
        'pencil',
        'review-server',
        'scaffold-mcp',
      ]);
    });
  });

  it('passes upstream config directly to the embedded client container', async () => {
    writeRepoConfig({
      'mcp-proxy': {
        type: 'stdio',
        command: 'npx',
        args: ['mcp-serve', '--config', './mcp-config.yaml'],
      },
    });
    const upstreamConfig = path.join(repoRoot, 'mcp-config.yaml');
    fs.writeFileSync(upstreamConfig, 'mcpServers:\n  review-server:\n    command: reviewer\n');
    const { pi } = fakePi();
    const active = await session(pi);
    await active.install();

    await active.start();

    expect(createProxyContainer).toHaveBeenCalledWith(
      expect.objectContaining({
        configSources: expect.arrayContaining([{ path: upstreamConfig, format: 'claude' }]),
      }),
    );
    expect(createProxyContainer.mock.calls[0]?.[0]?.configSources).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ path: expect.stringContaining('shared-') })]),
    );
  });

  it('keeps output warnings non-blocking, bounded, deduplicated and scoped to the live session', async () => {
    const { pi, activeTools } = fakePi();
    const active = await session(pi);
    await active.install();
    await active.start();
    const validation = createProxyContainer.mock.calls[0]?.[0].outputSchemaValidation as {
      mode: string;
      onWarning: (warning: McpOutputSchemaWarning) => void;
    };
    expect(validation.mode).toBe('warn');
    const warning: McpOutputSchemaWarning = {
      serverName: 'pencil',
      toolName: 'get_screenshot',
      method: 'tools/list',
      path: 'outputSchema.type',
      message: 'Expected an object output schema.',
    };
    validation.onWarning(warning);
    validation.onWarning(warning);
    emitState({ serverName: 'pencil', state: 'connected' });
    await vi.waitFor(() => expect(activeTools()).toContain('pencil_get_screenshot'));
    expect(active.getToolWarnings()).toEqual({
      mcp_use: [{ source: 'pencil/get_screenshot (tools/list)', path: warning.path, message: warning.message }],
      pencil_get_screenshot: [
        { source: 'pencil/get_screenshot (tools/list)', path: warning.path, message: warning.message },
      ],
    });
    const output = { content: [{ type: 'text', text: 'actual output' }] };
    callTool.mockImplementationOnce(async () => {
      validation.onWarning({ ...warning, method: 'tools/call', path: 'structuredContent' });
      return output;
    });
    await expect(active.invokeTool('pencil_get_screenshot', {})).resolves.toMatchObject(output);
    expect(callTool).toHaveBeenCalledTimes(1);
    expect(active.getToolWarnings().mcp_use).toHaveLength(2);
    callTool.mockResolvedValue(output);
    await active.invokeTool('pencil_get_screenshot', {});
    expect(active.getToolWarnings().mcp_use).toHaveLength(1);
    for (let i = 0; i < 100; i++) validation.onWarning({ ...warning, path: `outputSchema.properties.field${i}` });
    expect(active.getToolWarnings().mcp_use).toHaveLength(64);
    expect(active.getSnapshot().servers[0]?.error).toBeUndefined();
    expect(active.getDiagnostics()).toEqual([]);
    await active.disconnect('pencil');
    validation.onWarning(warning);
    expect(active.getToolWarnings()).toEqual({});
    await active.start();
    validation.onWarning(warning);
    expect(active.getToolWarnings()).toEqual({});
    await active.dispose();
    expect(active.getToolWarnings()).toEqual({});
  });

  it('admits detached startup before checking the environment or building a container', async () => {
    const guard = vi.fn(async () => undefined);
    const selection = createMcpSelection();
    vi.spyOn(selection, 'capture').mockReturnValue(guard);
    const active = await session(fakePi().pi, {
      selection,
      invocation: { runExit: () => Effect.runPromiseExit(Effect.interrupt) },
    });
    await active.reconfigure(configuration());
    await active.start().catch(() => undefined);
    expect(guard).not.toHaveBeenCalled();
    expect(createProxyContainer).not.toHaveBeenCalled();
    await active.dispose();
  });

  it('replaces the container when the exact session cwd changes under the same MCP projection', async () => {
    const { pi } = fakePi();
    const active = await session(pi);
    const config = configuration();
    const firstCwd = path.join(repoRoot, 'first');
    const secondCwd = path.join(repoRoot, 'second');

    await active.reconfigure(config, firstCwd);
    await vi.waitFor(() => expect(createProxyContainer).toHaveBeenCalledTimes(1));
    await active.reconfigure(config, secondCwd);
    await vi.waitFor(() => expect(createProxyContainer).toHaveBeenCalledTimes(2));
    expect(createProxyContainer.mock.calls.map(([options]) => options.executionCwd)).toEqual([firstCwd, secondCwd]);
    expect(createProxyContainer.mock.calls.map(([options]) => options.workspaceRoot)).toEqual([repoRoot, repoRoot]);
    await active.dispose();
  });

  it('projects live OAuth evidence and fences delayed connected discovery after rejection', async () => {
    const { pi } = fakePi();
    const active = await session(pi);
    await active.install();
    await active.start();
    emitState({ serverName: 'pencil', state: 'connected', oauthEligible: true, oauthAuthorized: true });
    await vi.waitFor(() => expect(active.getServers()[0]?.oauthAuthorized).toBe(true));
    let finish!: (tools: never[]) => void;
    listTools.mockReturnValueOnce(
      new Promise<never[]>((resolve) => {
        finish = resolve;
      }),
    );
    emitState({ serverName: 'pencil', state: 'connected', oauthEligible: true, oauthAuthorized: true });
    await vi.waitFor(() => expect(finish).toBeDefined());
    emitState({ serverName: 'pencil', state: 'needs-auth', oauthEligible: true, oauthAuthorized: false });
    finish([]);
    await vi.waitFor(() => expect(active.getServers()[0]?.state).toBe('needs-auth'));
    expect(active.getServers()[0]).toMatchObject({ oauthEligible: true, oauthAuthorized: false });
    await active.disconnect('pencil');
    expect(active.getServers()[0]?.oauthAuthorized).toBe(false);
    await active.dispose();
  });

  describe('session-only disconnect', () => {
    it('closes the connection, deactivates tools, keeps credentials and allows reauthorization', async () => {
      const { pi, activeTools, definitions } = fakePi();
      const active = await session(pi);
      await active.install();
      await active.start();
      emitState({ serverName: 'pencil', state: 'connected' });
      await vi.waitFor(() => expect(activeTools()).toContain('pencil_get_screenshot'));
      await active.disconnect('pencil');
      expect(disconnectServer).toHaveBeenCalledWith('pencil');
      expect(active.getSnapshot().servers[0]?.state).toBe('closed');
      expect(activeTools()).toEqual(['read']);
      const store = createProxyContainer.mock.calls[0]?.[0]?.auth.tokenStore;
      expect(store.clear).not.toHaveBeenCalled();
      expect(store.write).not.toHaveBeenCalled();
      ensureConnected.mockClear();
      await expect(active.listResources('pencil')).rejects.toThrow('disconnected');
      await expect(definitions.get('pencil_get_screenshot')?.execute?.('stale-call', {})).rejects.toThrow(
        'no longer available',
      );
      expect(ensureConnected).not.toHaveBeenCalled();
      await active.reauthorize('pencil');
      expect(store.clear).toHaveBeenCalledWith('pencil');
      emitState({ serverName: 'pencil', state: 'connected' });
      await vi.waitFor(() => expect(activeTools()).toContain('pencil_get_screenshot'));
    });

    it('keeps a disconnected server hidden when the runtime is rebuilt, until it is reauthorized', async () => {
      const { pi, activeTools } = fakePi();
      const active = await session(pi);
      await active.install(configuration());
      await active.start();
      emitState({ serverName: 'pencil', state: 'connected' });
      await vi.waitFor(() => expect(activeTools()).toContain('pencil_get_screenshot'));
      await active.disconnect('pencil');
      disconnectServer.mockClear();

      await active.reconfigure(configuration(), path.join(repoRoot, 'elsewhere'));
      await vi.waitFor(() => expect(createProxyContainer).toHaveBeenCalledTimes(2));
      await vi.waitFor(() => expect(disconnectServer).toHaveBeenCalledWith('pencil'));
      emitState({ serverName: 'pencil', state: 'connected' });
      expect(active.getSnapshot().servers.find((server) => server.name === 'pencil')?.state).toBe('closed');
      expect(activeTools()).not.toContain('pencil_get_screenshot');

      await active.reauthorize('pencil');
      emitState({ serverName: 'pencil', state: 'connected' });
      await vi.waitFor(() => expect(activeTools()).toContain('pencil_get_screenshot'));
      await active.dispose();
    });
    it('ignores late tool discovery and connection events after disconnect', async () => {
      const { pi, activeTools } = fakePi();
      const active = await session(pi);
      await active.install();
      await active.start();
      let finishDiscovery: (tools: never[]) => void = () => undefined;
      const discovery = new Promise<never[]>((resolve) => {
        finishDiscovery = resolve;
      });
      listTools.mockReturnValue(discovery);
      emitState({ serverName: 'pencil', state: 'connected' });
      await vi.waitFor(() => expect(listTools).toHaveBeenCalledOnce());
      await active.disconnect('pencil');
      finishDiscovery([]);
      await discovery;
      await Promise.resolve();
      emitState({ serverName: 'pencil', state: 'connected' });
      expect(active.getSnapshot().servers[0]?.state).toBe('closed');
      expect(activeTools()).toEqual(['read']);
      expect(listTools).toHaveBeenCalledOnce();
    });

    it('reports disconnect failures without marking the server closed', async () => {
      const { pi } = fakePi();
      const active = await session(pi);
      await active.install();
      await expect(active.disconnect('missing')).rejects.toThrow('Unknown MCP server');
      await expect(active.disconnect('pencil')).rejects.toThrow();
      await active.start();
      disconnectServer.mockRejectedValueOnce(new Error('close failed'));
      await expect(active.disconnect('pencil')).rejects.toThrow('close failed');
      emitState({ serverName: 'pencil', state: 'connected' });
      await vi.waitFor(() => expect(active.getSnapshot().servers[0]?.state).toBe('connected'));
    });
  });

  describe('folding in a server as it connects', () => {
    it('restores the original declaration after a connection failure without registering it twice', async () => {
      const { pi, registered, definitions, activeTools } = fakePi();
      const active = await session(pi);
      await active.install();
      await active.start();
      emitState({ serverName: 'pencil', state: 'connected' });
      await vi.waitFor(() => expect(activeTools()).toContain('pencil_get_screenshot'));
      const original = definitions.get('pencil_get_screenshot');

      emitState({ serverName: 'pencil', state: 'failed', error: 'connection lost' });
      await vi.waitFor(() => expect(activeTools()).not.toContain('pencil_get_screenshot'));

      emitState({ serverName: 'pencil', state: 'connected' });
      await vi.waitFor(() => expect(activeTools()).toContain('pencil_get_screenshot'));
      expect(definitions.get('pencil_get_screenshot')).toMatchObject({ name: original?.name });
      expect(registered).toEqual(['pencil_get_screenshot']);
    });

    it('registers and activates its tools', async () => {
      const { pi, registered, activeTools } = fakePi();
      const active = await session(pi);
      await active.install();
      await active.start();

      emitState({ serverName: 'pencil', state: 'connected' });
      await vi.waitFor(() => expect(registered).toEqual(['pencil_get_screenshot']));

      expect(activeTools()).toEqual(['read', 'pencil_get_screenshot']);
      expect(active.getSnapshot().servers[0]).toMatchObject({ state: 'connected', tools: ['pencil_get_screenshot'] });
    });

    it('records a failure without asking the server for tools', async () => {
      const { pi, activeTools } = fakePi();
      const active = await session(pi);
      await active.install();
      await active.start();

      emitState({ serverName: 'pencil', state: 'failed', error: 'spawn ENOENT' });
      await vi.waitFor(() => expect(active.getSnapshot().servers[0].state).toBe('failed'));

      expect(listTools).not.toHaveBeenCalled();
      expect(activeTools()).toEqual(['read']);
    });

    it.each(['ensureConnected', 'listTools'] as const)(
      'records safe discovery errors from %s and recovers',
      async (operation) => {
        const failing = operation === 'ensureConnected' ? ensureConnected : listTools;
        failing.mockRejectedValue(new Error('secret-token https://private.example'));
        const { pi, activeTools } = fakePi();
        const active = await session(pi);
        await active.install();
        await active.start();
        const message = 'Could not discover tools for MCP server "pencil".';
        emitState({ serverName: 'pencil', state: 'connected' });
        await vi.waitFor(() => expect(active.getServers()[0].error).toBe(message));
        expect(active.getSnapshot().servers[0]).toMatchObject({ state: 'connected', tools: [] });
        expect(active.getDiagnostics()).toEqual([message]);
        expect(activeTools()).toEqual(['read']);
        const listener = vi.fn();
        active.onChange(listener);
        emitState({ serverName: 'pencil', state: 'connected' });
        await vi.waitFor(() => expect(listener).toHaveBeenCalledOnce());
        expect(active.getDiagnostics()).toEqual([message]);
        ensureConnected.mockResolvedValue({ callTool, listTools, listResources });
        listTools.mockResolvedValue([{ name: 'get_screenshot', inputSchema: { type: 'object' } }]);
        emitState({ serverName: 'pencil', state: 'connected' });
        await vi.waitFor(() => expect(activeTools()).toContain('pencil_get_screenshot'));
        expect(active.getServers()[0].error).toBeUndefined();
      },
    );

    it('accepts successful empty discovery and clears a previous error', async () => {
      const active = await session(fakePi().pi);
      await active.install();
      await active.start();
      listTools.mockResolvedValue([]);
      emitState({ serverName: 'pencil', state: 'connected' });
      await vi.waitFor(() => expect(active.getServers()[0].state).toBe('connected'));
      expect(active.getServers()[0].error).toBeUndefined();
      expect(active.getDiagnostics()).toEqual([]);
      listTools.mockRejectedValueOnce(new Error('sensitive'));
      emitState({ serverName: 'pencil', state: 'connected' });
      await vi.waitFor(() => expect(active.getServers()[0].error).toBeDefined());
      listTools.mockResolvedValue([]);
      emitState({ serverName: 'pencil', state: 'connected' });
      await vi.waitFor(() => expect(active.getServers()[0].error).toBeUndefined());
      expect(active.getSnapshot().servers[0]).toMatchObject({ state: 'connected', tools: [] });
      expect(active.getDiagnostics()).toHaveLength(1);
    });

    it.each(['disconnect', 'restart', 'dispose'] as const)(
      'ignores rejected discovery after %s',
      async (retirement) => {
        const { pi, registered } = fakePi();
        const active = await session(pi);
        await active.install();
        await active.start();
        let reject!: (error: Error) => void;
        listTools.mockReturnValueOnce(
          new Promise((_, rejectDiscovery) => {
            reject = rejectDiscovery;
          }),
        );
        emitState({ serverName: 'pencil', state: 'connected' });
        await vi.waitFor(() => expect(listTools).toHaveBeenCalledOnce());
        if (retirement === 'disconnect') await active.disconnect('pencil');
        else if (retirement === 'restart') await active.start();
        else await active.dispose();
        const snapshot = active.getSnapshot();
        const listener = vi.fn();
        active.onChange(listener);
        reject(new Error('sensitive stale failure'));
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(active.getSnapshot()).toEqual(snapshot);
        expect(active.getDiagnostics()).toEqual([]);
        expect(listener).not.toHaveBeenCalled();
        expect(registered).toEqual([]);
      },
    );

    // A `/domains` switch replaces the runtime; a change from the old one must not
    // write tools into the new session.
    it('ignores a change from a container that is no longer live', async () => {
      const { pi, registered } = fakePi();
      const active = await session(pi);
      await active.install();
      await active.start();
      const staleEmit = emitState;

      await active.start();
      staleEmit({ serverName: 'pencil', state: 'connected' });
      await new Promise((resolve) => setTimeout(resolve, 10));

      expect(registered).toEqual([]);
    });
  });

  describe('reconfigure', () => {
    it('returns early for an unchanged fingerprint without rebuilding or re-registering', async () => {
      const { pi, registered } = fakePi();
      const active = await session(pi);
      await active.install(configuration({ allowlist: { servers: ['pencil', 'boomlink'] } }));
      await active.start();

      await active.reconfigure(configuration({ allowlist: { servers: ['boomlink', 'pencil'] } }));

      expect(createProxyContainer).toHaveBeenCalledOnce();
      expect(registered).toEqual([]);
    });

    it('rebuilds sources and allowlists while retiring the old runtime', async () => {
      const pluginConfig = path.join(repoRoot, 'design.mcp.json');
      fs.writeFileSync(pluginConfig, JSON.stringify({ mcpServers: { figma: { command: 'figma' } } }));
      const { pi, activeTools } = fakePi();
      const active = await session(pi);
      await active.install(configuration());
      await active.start();

      await active.reconfigure(
        configuration({
          generatedConfigPath: path.join(repoRoot, 'domain-mcp.json'),
          pluginConfigPaths: [pluginConfig],
          allowlist: { servers: ['figma'] },
        }),
      );

      expect(active.getSnapshot().servers.map((server) => server.name)).toEqual(['figma']);
      expect(activeTools()).toEqual(['read']);
      expect(runtimeDisposals[0]).toHaveBeenCalledOnce();
      await vi.waitFor(() => expect(createProxyContainer).toHaveBeenCalledTimes(2));
    });

    it('deactivates removed wrappers and registers each newly selected tool once', async () => {
      const { pi, registered, activeTools } = fakePi();
      const active = await session(pi);
      await active.install(configuration());
      await active.start();
      emitState({ serverName: 'pencil', state: 'connected' });
      await vi.waitFor(() => expect(activeTools()).toEqual(['read', 'pencil_get_screenshot']));

      writeRepoConfig({ boomlink: { type: 'stdio', command: 'boomlink' } });
      listTools.mockResolvedValue([{ name: 'search', inputSchema: { type: 'object' } }]);
      await active.reconfigure(configuration({ generatedConfigPath: path.join(repoRoot, 'domain-mcp.json') }));
      expect(activeTools()).toEqual(['read']);
      await vi.waitFor(() => expect(createProxyContainer).toHaveBeenCalledTimes(2));
      emitState({ serverName: 'boomlink', state: 'connected' });
      await vi.waitFor(() => expect(activeTools()).toEqual(['read', 'boomlink_search']));

      expect(registered).toEqual(['pencil_get_screenshot', 'boomlink_search']);
    });

    it('hides incompatible schema reuse and makes the retained wrapper fail closed', async () => {
      const { pi, registered, definitions, activeTools } = fakePi();
      const active = await session(pi);
      await active.install(configuration());
      await active.start();
      emitState({ serverName: 'pencil', state: 'connected' });
      await vi.waitFor(() => expect(registered).toEqual(['pencil_get_screenshot']));

      listTools.mockResolvedValue([
        {
          name: 'get_screenshot',
          inputSchema: { type: 'object', properties: { format: { type: 'string' } } },
        },
      ]);
      await active.reconfigure(configuration({ generatedConfigPath: path.join(repoRoot, 'domain-mcp.json') }));
      await vi.waitFor(() => expect(createProxyContainer).toHaveBeenCalledTimes(2));
      emitState({ serverName: 'pencil', state: 'connected' });
      await vi.waitFor(() => expect(active.getDiagnostics()).toEqual([expect.stringContaining('relaunched')]));

      expect(registered).toEqual(['pencil_get_screenshot']);
      expect(activeTools()).toEqual(['read']);
      await expect(definitions.get('pencil_get_screenshot')?.execute?.('call-1', {})).rejects.toThrow(
        'no longer available',
      );
    });

    it('rejects authorization callbacks from a retired generation', async () => {
      const { pi } = fakePi();
      const active = await session(pi);
      await active.install(configuration());
      await active.start();
      const staleAuthorization = createProxyContainer.mock.calls[0]?.[0]?.auth?.onAuthorizationUrl as
        | ((url: URL, serverName: string) => void)
        | undefined;

      await active.reconfigure(configuration({ generatedConfigPath: path.join(repoRoot, 'domain-mcp.json') }));
      staleAuthorization?.(new URL('https://example.test/authorize'), 'pencil');

      await expect(active.openAuthorizationPage('pencil')).rejects.toThrow('No authorization page');
    });
  });

  describe('unauthorize', () => {
    it('clears credentials after disconnect, retains configuration and fences late callbacks', async () => {
      const active = await session(fakePi().pi);
      await active.install();
      await active.start();
      const original = fs.readFileSync(path.join(repoRoot, '.mcp.json'), 'utf8');
      const store = createProxyContainer.mock.calls[0]![0].auth.tokenStore;
      const authorize = createProxyContainer.mock.calls[0]![0].auth.onAuthorizationUrl;
      await active.unauthorize('pencil');
      expect(disconnectServer).toHaveBeenCalledWith('pencil');
      expect(store.clear).toHaveBeenCalledWith('pencil');
      expect(disconnectServer.mock.invocationCallOrder[0]).toBeLessThan(store.clear.mock.invocationCallOrder[0]);
      expect(ensureConnected).not.toHaveBeenCalled();
      expect(active.hasConfiguredServer('pencil')).toBe(true);
      expect(fs.readFileSync(path.join(repoRoot, '.mcp.json'), 'utf8')).toBe(original);
      authorize(new URL('https://example.test/late'), 'pencil');
      emitState({ serverName: 'pencil', state: 'connected' });
      await Promise.resolve();
      expect(active.getServers()).toEqual([expect.objectContaining({ name: 'pencil', state: 'closed' })]);
      await expect(active.openAuthorizationPage('pencil')).rejects.toThrow('No authorization page');
      await expect(active.listResources('pencil')).rejects.toThrow('disconnected');
    });

    it('never clears credentials when disconnect fails', async () => {
      const active = await session(fakePi().pi);
      await active.install();
      await active.start();
      const store = createProxyContainer.mock.calls[0]![0].auth.tokenStore;
      disconnectServer.mockRejectedValueOnce(new Error('close failed'));
      await expect(active.unauthorize('pencil')).rejects.toThrow('close failed');
      expect(store.clear).not.toHaveBeenCalled();
    });

    it('reports clear failure and leaves the session safely disconnected', async () => {
      const active = await session(fakePi().pi);
      await active.install();
      await active.start();
      const store = createProxyContainer.mock.calls[0]![0].auth.tokenStore;
      store.clear.mockRejectedValueOnce(new Error('vault unavailable'));
      await expect(active.unauthorize('pencil')).rejects.toThrow('vault unavailable');
      expect(active.getServers()[0]?.state).toBe('closed');
      await expect(active.listResources('pencil')).rejects.toThrow('disconnected');
      expect(ensureConnected).not.toHaveBeenCalled();
    });

    it('does not clear an old store after a lifecycle change during disconnect', async () => {
      const active = await session(fakePi().pi);
      await active.install();
      await active.start();
      const store = createProxyContainer.mock.calls[0]![0].auth.tokenStore;
      let release!: () => void;
      disconnectServer.mockImplementationOnce(() => new Promise<void>((resolve) => (release = resolve)));
      const result = active.unauthorize('pencil');
      const rejection = expect(result).rejects.toThrow('retired');
      await active.reconfigure(configuration({ enabled: false }));
      release();
      await rejection;
      expect(store.clear).not.toHaveBeenCalled();
    });

    it.each([false, true])('waits for the auth lock and fences a queued clear when retired=%s', async (retired) => {
      const store = new MemoryTokenStore();
      const active = await session(fakePi().pi, { tokenStore: store });
      await active.install();
      await active.start();
      let release!: () => void;
      let entered!: () => void;
      const ready = new Promise<void>((resolve) => (entered = resolve));
      const pendingAuth = withTokenStoreLock(store, 'pencil', async () => {
        entered();
        await new Promise<void>((resolve) => (release = resolve));
        await store.write('pencil', { tokens: { access_token: 'late-auth', token_type: 'Bearer' } });
      });
      await ready;
      const clear = vi.spyOn(store, 'clear');
      const result = active.unauthorize('pencil');
      const outcome = retired ? expect(result).rejects.toThrow('retired') : expect(result).resolves.toBeUndefined();
      await vi.waitFor(() => expect(active.getServers()[0]?.state).toBe('closed'));
      expect(clear).not.toHaveBeenCalled();
      if (retired) await active.dispose();
      release();
      await pendingAuth;
      await outcome;
      expect(clear).toHaveBeenCalledTimes(retired ? 0 : 1);
      expect((await store.read('pencil'))?.tokens?.access_token).toBe(retired ? 'late-auth' : undefined);
    });

    it('prevents an overlapping reauthorization from reconnecting after disconnect', async () => {
      const active = await session(fakePi().pi);
      await active.install();
      await active.start();
      let release!: () => void;
      disconnectServer.mockImplementationOnce(() => new Promise<void>((resolve) => (release = resolve)));
      const authorization = active.reauthorize('pencil');
      await active.unauthorize('pencil');
      release();
      await authorization;
      expect(ensureConnected).not.toHaveBeenCalled();
      expect(active.getServers()[0]?.state).toBe('closed');
    });
  });

  describe('reauthorize', () => {
    it('joins pending startup and authorizes only the requested server', async () => {
      writeRepoConfig({ cloudflare: { type: 'http', url: 'https://example.test/mcp' } });
      const active = await session(fakePi().pi);
      await active.install();
      const startup = active.start();
      await Promise.all([startup, active.reauthorize('cloudflare')]);
      expect(createProxyContainer).toHaveBeenCalledOnce();
      expect(ensureConnected).toHaveBeenCalledExactlyOnceWith('cloudflare');
    });

    it.each([true, false])('recovers once after pending startup fails (success=%s)', async (success) => {
      const active = await session(fakePi().pi);
      await active.install();
      createProxyContainer.mockRejectedValueOnce(new Error('startup failed'));
      if (!success) createProxyContainer.mockRejectedValueOnce(new Error('recovery failed'));
      const startup = expect(active.start()).rejects.toThrow('startup failed');
      const authorization = active.reauthorize('pencil');
      if (success) await authorization;
      else await expect(authorization).rejects.toThrow('recovery failed');
      await startup;
      expect(createProxyContainer).toHaveBeenCalledTimes(2);
      expect(ensureConnected).toHaveBeenCalledTimes(success ? 1 : 0);
    });

    it('does not recover in a replacement environment', async () => {
      const selection = createMcpSelection();
      const active = await session(fakePi().pi, { selection });
      await active.install();
      const authorization = active.reauthorize('pencil');
      selection.invalidate();
      await expect(authorization).rejects.toThrow('environment changed');
      expect(createProxyContainer).not.toHaveBeenCalled();
      expect(ensureConnected).not.toHaveBeenCalled();
    });

    it.each(['disconnect', 'invalidate'])('cancels pending authorization on %s', async (action) => {
      const active = await session(fakePi().pi);
      await active.install();
      const startup = active.start();
      const authorization = active.reauthorize('pencil');
      if (action === 'disconnect') await active.disconnect('pencil');
      else active.invalidate();
      await Promise.all([startup, authorization]);
      expect(ensureConnected).not.toHaveBeenCalled();
      expect(createProxyContainer.mock.calls.length).toBeLessThanOrEqual(1);
    });

    it('drops the connection and stale OAuth registration before reconnecting', async () => {
      const { pi } = fakePi();
      const active = await session(pi);
      await active.install();
      await active.start();
      const store = createProxyContainer.mock.calls[0]?.[0]?.auth.tokenStore;

      await active.reauthorize('boomlink');

      expect(disconnectServer).toHaveBeenCalledWith('boomlink');
      expect(store.clear).toHaveBeenCalledWith('boomlink');
      expect(ensureConnected).toHaveBeenCalledWith('boomlink');
      expect(disconnectServer.mock.invocationCallOrder[0]).toBeLessThan(store.clear.mock.invocationCallOrder[0]);
      expect(store.clear.mock.invocationCallOrder[0]).toBeLessThan(ensureConnected.mock.invocationCallOrder[0]);
    });

    it('does not clear credentials or reconnect after a domain switch during disconnect', async () => {
      const active = await session(fakePi().pi);
      await active.install();
      await active.start();
      const store = createProxyContainer.mock.calls[0]?.[0]?.auth.tokenStore;
      let release!: () => void;
      disconnectServer.mockImplementation(() => new Promise<void>((resolve) => (release = resolve)));

      const authorization = active.reauthorize('pencil');
      await active.reconfigure(configuration({ enabled: false }));
      release();
      await authorization;

      expect(store.clear).not.toHaveBeenCalled();
      expect(ensureConnected).not.toHaveBeenCalled();
    });

    it('does not deliver a queued OAuth URL to a retired session', async () => {
      const onAuthorizationUrl = vi.fn();
      const active = new McpSession({
        fs: hostFs,
        proxyHost,
        path,
        onAuthorizationUrl,
        tokenStore: { read: vi.fn(), write: vi.fn(), clear: vi.fn() },
      });
      await active.install(configuration());
      await active.start();
      const authorize = createProxyContainer.mock.calls[0]?.[0]?.auth?.onAuthorizationUrl;
      authorize(new URL('https://auth.example.test/waiting'), 'pencil');
      await active.reconfigure(configuration({ enabled: false }));

      expect(onAuthorizationUrl).not.toHaveBeenCalled();
    });

    it('clears the previous URL before retry even when disconnect rejects without a state event', async () => {
      const active = await session(fakePi().pi);
      await active.install();
      await active.start();
      const authorize = createProxyContainer.mock.calls[0]?.[0]?.auth?.onAuthorizationUrl;
      authorize(new URL('https://auth.example.test/old'), 'pencil');
      const listener = vi.fn();
      active.onChange(listener);
      disconnectServer.mockImplementation(async () => {
        expect(active.getServers()[0].authorizationUrl).toBeUndefined();
        throw new Error('disconnect failed');
      });
      await expect(active.reauthorize('pencil')).rejects.toThrow('disconnect failed');
      expect(listener).toHaveBeenCalledOnce();
    });

    it.each(['connected', 'failed', 'closed', 'degraded'] as const)(
      'retains URLs while needs-auth is waiting and clears them on %s',
      async (state) => {
        const hostCallback = vi.fn().mockRejectedValue(new Error('browser unavailable'));
        const active = new McpSession({
          fs: hostFs,
          proxyHost,
          path,
          onAuthorizationUrl: hostCallback,
          tokenStore: { read: vi.fn(), write: vi.fn(), clear: vi.fn() },
        });
        await active.install(configuration());
        await active.start();
        const authorize = createProxyContainer.mock.calls[0]?.[0]?.auth?.onAuthorizationUrl;
        const url = new URL('https://auth.example.test/waiting');
        authorize(url, 'pencil');
        emitState({ serverName: 'pencil', state: 'needs-auth' });
        await vi.waitFor(() => expect(active.getServers()[0].state).toBe('needs-auth'));
        await vi.waitFor(() => expect(active.getDiagnostics().join()).toContain('browser unavailable'));
        expect(active.getServers()[0].authorizationUrl).toBe(url.toString());
        emitState({ serverName: 'pencil', state });
        await vi.waitFor(() => expect(active.getServers()[0].state).toBe(state));
        expect(active.getServers()[0].authorizationUrl).toBeUndefined();
      },
    );

    it('says so when the runtime has not started', async () => {
      const { pi } = fakePi();

      await expect((await session(pi)).reauthorize('boomlink')).rejects.toThrow('has not started yet');
    });
  });

  describe('enabling and disabling', () => {
    async function connectedSession() {
      const fake = fakePi();
      const active = await session(fake.pi);
      await active.install();
      await active.start();
      emitState({ serverName: 'pencil', state: 'connected' });
      await vi.waitFor(() => expect(fake.activeTools()).toEqual(['read', 'pencil_get_screenshot']));
      return { ...fake, active };
    }

    it('withholds a disabled server tools while leaving the rest of Pi alone', async () => {
      const { active, activeTools } = await connectedSession();

      active.setEnabled('pencil', false);

      expect(activeTools()).toEqual(['read']);
      expect(active.activeToolDefinitions()).toEqual([]);
    });

    it('restores them on the way back without re-registering anything', async () => {
      const { active, activeTools, registered } = await connectedSession();
      active.setEnabled('pencil', false);

      active.setEnabled('pencil', true);

      expect(activeTools()).toEqual(['read', 'pencil_get_screenshot']);
      expect(registered).toEqual(['pencil_get_screenshot']);
    });

    // Disable is a reversible session visibility control; authorization and the
    // live connection stay warm for an instant enable.
    it('never drops the connection', async () => {
      const { active } = await connectedSession();

      active.setEnabled('pencil', false);

      expect(disconnectServer).not.toHaveBeenCalled();
    });
  });

  describe('remote tool invocations', () => {
    it.each([true, false])(
      'cancels queued calls before dialing and releases permits after failures (mounted: %s)',
      async (mounted) => {
        const active = await session(fakePi().pi, mounted ? { invocation: { runExit: Effect.runPromiseExit } } : {});
        await active.install();
        await Promise.all([active.start(), active.start()]);
        expect(createProxyContainer).toHaveBeenCalledOnce();
        emitState({ serverName: 'pencil', state: 'connected' });
        await vi.waitFor(() => expect(active.activeToolDefinitions()).toHaveLength(1));
        ensureConnected.mockClear();
        let release!: () => void;
        const stalled = new Promise<void>((resolve) => {
          release = resolve;
        });
        callTool.mockImplementation(async () => {
          await stalled;
          throw new Error('offline');
        });
        const calls = Array.from({ length: 16 }, () => active.invokeTool('pencil_get_screenshot', {}));
        await vi.waitFor(() => expect(callTool).toHaveBeenCalledTimes(16));
        const controller = new AbortController();
        const pending = active.invokeTool('pencil_get_screenshot', {}, controller.signal);
        controller.abort(new Error('cancelled while queued'));
        await expect(pending).rejects.toThrow('cancelled while queued');
        expect(ensureConnected).toHaveBeenCalledTimes(16);
        release();
        await Promise.all(calls.map((call) => expect(call).rejects.toThrow('offline')));
        callTool.mockResolvedValue({ content: [] });
        await active.invokeTool('pencil_get_screenshot', {});
        expect(callTool).toHaveBeenCalledTimes(17);
        await active.dispose();
      },
    );

    it('calls the active tool through the live session runtime', async () => {
      const { pi } = fakePi();
      const active = await session(pi);
      await active.install();
      await active.start();
      emitState({ serverName: 'pencil', state: 'connected' });
      await vi.waitFor(() => expect(active.activeToolDefinitions()).toHaveLength(1));
      callTool.mockResolvedValue({ content: [{ type: 'text', text: 'ok' }] });

      await expect(active.invokeTool('pencil_get_screenshot', { quality: 'full' })).resolves.toEqual({
        content: [{ type: 'text', text: 'ok' }],
        details: { server: 'pencil', tool: 'get_screenshot' },
      });
      expect(callTool).toHaveBeenCalledWith(
        'get_screenshot',
        { quality: 'full' },
        { timeout: 500, signal: expect.any(AbortSignal), onResult: expect.any(Function) },
      );
    });

    describe('file parameters', () => {
      const uploadTool = {
        name: 'get_screenshot',
        inputSchema: { type: 'object', properties: { image: { type: 'object' }, note: { type: 'string' } } },
        _meta: { 'openai/fileParams': ['image'] },
      };
      const shared = {
        url: `https://tunnel.example/mcp-file/${'a'.repeat(43)}`,
        fileName: 'shot.png',
        mimeType: 'image/png',
        size: 3,
        expiresAt: Date.now() + 600_000,
        maxDownloads: 3,
        revoke: vi.fn(),
      };

      async function fileSession(publishFile?: McpSessionOptions['publishFile']) {
        listTools.mockResolvedValue([uploadTool]);
        const active = await session(fakePi().pi, publishFile === undefined ? {} : { publishFile });
        await active.install();
        await active.start();
        emitState({ serverName: 'pencil', state: 'connected' });
        await vi.waitFor(() => expect(active.activeToolDefinitions()[0]?._meta).toBeDefined());
        ensureConnected.mockClear();
        return active;
      }

      it('sends the published file and revokes it once the call settles', async () => {
        const publishFile = vi.fn().mockResolvedValue(shared);
        const active = await fileSession(publishFile);
        callTool.mockImplementation(async () => {
          expect(shared.revoke).not.toHaveBeenCalled();
          return { content: [{ type: 'text', text: 'ok' }] };
        });
        const parameters = { image: { path: 'shots/shot.png' }, note: 'hi' };

        await active.invokeTool('pencil_get_screenshot', parameters);

        expect(publishFile).toHaveBeenCalledExactlyOnceWith(
          'shots/shot.png',
          expect.objectContaining({ serverName: 'pencil', toolName: 'get_screenshot' }),
          expect.any(AbortSignal),
        );
        expect(callTool).toHaveBeenCalledWith(
          'get_screenshot',
          {
            image: {
              file_id: expect.stringMatching(/^pofile_/u),
              download_url: shared.url,
              file_name: 'shot.png',
              mime_type: 'image/png',
            },
            note: 'hi',
          },
          expect.objectContaining({ timeout: 500 }),
        );
        expect(parameters).toEqual({ image: { path: 'shots/shot.png' }, note: 'hi' });
        expect(shared.revoke).toHaveBeenCalledOnce();
      });

      it('revokes the link when the server call fails', async () => {
        const active = await fileSession(vi.fn().mockResolvedValue(shared));
        callTool.mockRejectedValue(new Error('upstream down'));

        await expect(active.invokeTool('pencil_get_screenshot', { image: { path: 'shot.png' } })).rejects.toThrow(
          'upstream down',
        );
        expect(shared.revoke).toHaveBeenCalledOnce();
      });

      it('revokes the link once when the server cannot be reached after the share', async () => {
        const active = await fileSession(vi.fn().mockResolvedValue(shared));
        ensureConnected.mockRejectedValue(new Error('pencil unreachable'));

        await expect(active.invokeTool('pencil_get_screenshot', { image: { path: 'shot.png' } })).rejects.toThrow(
          'pencil unreachable',
        );
        expect(shared.revoke).toHaveBeenCalledOnce();
        expect(callTool).not.toHaveBeenCalled();
      });

      describe('through the server root publisher', () => {
        /** A session from createMcpServerRoot, so the file publisher is the one the root wires in. */
        async function rootFileSession(agent?: { request: ReturnType<typeof vi.fn> }) {
          listTools.mockResolvedValue([uploadTool]);
          const shareFile = vi.fn().mockResolvedValue(shared);
          const appendCustomEntry = vi.fn().mockResolvedValue(undefined);
          const root = createMcpServerRoot({
            path,
            scope: {
              resolve: (contract: { key?: string }) => (contract?.key === PO_FS_CONTRACT.key ? hostFs : undefined),
            },
            root: { proxyHost, settings: createMcpHostSettings(path, () => hostFs) },
            host: { context: { shareFile } },
            ...(agent === undefined
              ? {}
              : { agent: { context: { client: { request: agent.request }, session: { appendCustomEntry } } } }),
            signal: new AbortController().signal,
          } as unknown as McpServerRootContext);
          const active = root.value.session;
          await active.install(configuration());
          await active.start();
          emitState({ serverName: 'pencil', state: 'connected' });
          await vi.waitFor(() => expect(active.activeToolDefinitions()[0]?._meta).toBeDefined());
          ensureConnected.mockClear();
          return { active, shareFile, appendCustomEntry };
        }

        it('asks the user before the server sees the published file, then revokes it', async () => {
          const request = vi.fn().mockResolvedValue(true);
          const { active, shareFile, appendCustomEntry } = await rootFileSession({ request });
          callTool.mockImplementation(async () => {
            expect(request).toHaveBeenCalledOnce();
            expect(shared.revoke).not.toHaveBeenCalled();
            return { content: [{ type: 'text', text: 'ok' }] };
          });

          await active.invokeTool('pencil_get_screenshot', { image: { path: 'shots/shot.png' } });

          expect(shareFile).toHaveBeenCalledExactlyOnceWith('shots/shot.png', 'pencil / get_screenshot');
          expect(request).toHaveBeenCalledWith(expect.objectContaining({ kind: 'confirm' }), expect.any(AbortSignal));
          expect(appendCustomEntry).toHaveBeenCalledWith(
            'mcp.file.share',
            expect.objectContaining({ outcome: 'shared' }),
          );
          expect(callTool).toHaveBeenCalledWith(
            'get_screenshot',
            { image: expect.objectContaining({ download_url: shared.url, file_name: 'shot.png' }) },
            expect.anything(),
          );
          expect(shared.revoke).toHaveBeenCalledOnce();
        });

        it('fails closed without a client to approve the share', async () => {
          const { active, shareFile } = await rootFileSession();

          await expect(active.invokeTool('pencil_get_screenshot', { image: { path: 'shot.png' } })).rejects.toThrow(
            'There is no Po client to approve sharing "shot.png".',
          );
          expect(shareFile).toHaveBeenCalledOnce();
          expect(shared.revoke).toHaveBeenCalledOnce();
          expect(ensureConnected).not.toHaveBeenCalled();
          expect(callTool).not.toHaveBeenCalled();
        });
      });

      it.each([
        ['a refused share', new Error('Remote access is off')],
        ['a declined consent', new Error('The user declined to share "shot.png".')],
      ])('never dials the server after %s', async (_label, error) => {
        const active = await fileSession(vi.fn().mockRejectedValue(error));

        await expect(active.invokeTool('pencil_get_screenshot', { image: { path: 'shot.png' } })).rejects.toThrow(
          error.message,
        );
        expect(ensureConnected).not.toHaveBeenCalled();
        expect(callTool).not.toHaveBeenCalled();
      });

      it('refuses a file without a publisher before dialing the server', async () => {
        const active = await fileSession();

        await expect(active.invokeTool('pencil_get_screenshot', { image: { path: 'shot.png' } })).rejects.toThrow(
          'needs the Po web host with remote access on',
        );
        expect(ensureConnected).not.toHaveBeenCalled();
      });

      it('leaves calls to tools without file parameters unchanged', async () => {
        listTools.mockResolvedValue([{ name: 'get_screenshot', inputSchema: { type: 'object' } }]);
        const publishFile = vi.fn();
        const active = await session(fakePi().pi, { publishFile });
        await active.install();
        await active.start();
        emitState({ serverName: 'pencil', state: 'connected' });
        await vi.waitFor(() => expect(active.activeToolDefinitions()).toHaveLength(1));
        callTool.mockResolvedValue({ content: [] });

        await active.invokeTool('pencil_get_screenshot', { image: { path: 'shot.png' } });

        expect(publishFile).not.toHaveBeenCalled();
        expect(callTool).toHaveBeenCalledWith('get_screenshot', { image: { path: 'shot.png' } }, expect.anything());
      });
    });

    it('captures pre-guard component data and forwards cancellation while keeping the guarded result', async () => {
      const active = await session(fakePi().pi);
      await active.install();
      await active.start();
      listTools.mockResolvedValue([
        { name: 'get_screenshot', inputSchema: { type: 'object' }, _meta: { ui: { resourceUri: 'ui://canvas' } } },
      ]);
      emitState({ serverName: 'pencil', state: 'connected' });
      await vi.waitFor(() => expect(active.activeToolDefinitions()[0]?._meta).toBeDefined());
      const tool = active.activeToolDefinitions()[0];
      expect(tool).toBeDefined();
      if (!tool) return;
      const controller = new AbortController();
      const original = {
        content: [{ type: 'text' as const, text: 'raw' }],
        structuredContent: { privatePayload: 'x'.repeat(20_000) },
        _meta: { sentinel: 'private' },
      };
      callTool.mockImplementation(
        async (_name: string, _args: unknown, options: { onResult(value: typeof original): void }) => {
          options.onResult(original);
          return { content: [{ type: 'text', text: 'guard summary' }] };
        },
      );
      const result = await active.invokeTool(tool.piName, {}, controller.signal);
      expect(result.content).toEqual([{ type: 'text', text: 'guard summary' }]);
      expect(result.details).toMatchObject({ app: { resourceUri: 'ui://canvas', result: original } });
      expect(callTool).toHaveBeenCalledWith(
        'get_screenshot',
        {},
        expect.objectContaining({ signal: expect.any(AbortSignal), timeout: 500 }),
      );
      controller.abort();
      expect(callTool.mock.calls[0]?.[2].signal.aborted).toBe(true);
    });

    it('reads only an advertised App resource and rejects a resource answer after runtime retirement', async () => {
      const active = await session(fakePi().pi);
      await active.install();
      await active.start();
      listTools.mockResolvedValue([
        { name: 'get_screenshot', inputSchema: { type: 'object' }, _meta: { ui: { resourceUri: 'ui://canvas' } } },
      ]);
      emitState({ serverName: 'pencil', state: 'connected' });
      await vi.waitFor(() => expect(active.activeToolDefinitions()[0]?._meta).toBeDefined());
      const resource = {
        contents: [{ uri: 'ui://canvas', mimeType: 'text/html;profile=mcp-app', text: '<p>App</p>' }],
      };
      const readResource = vi.fn().mockResolvedValue(resource);
      ensureConnected.mockResolvedValue({ callTool, listTools, listResources, readResource });
      const controller = new AbortController();
      await expect(active.readAppResource('pencil', 'get_screenshot', 'ui://other')).rejects.toThrow('not available');
      expect(readResource).not.toHaveBeenCalled();
      await expect(
        active.readAppResource('pencil', 'get_screenshot', 'ui://canvas', controller.signal),
      ).resolves.toEqual(resource);
      expect(readResource).toHaveBeenCalledWith('ui://canvas', { signal: expect.any(AbortSignal), timeout: 500 });
      controller.abort();
      expect(readResource.mock.calls[0]?.[1].signal.aborted).toBe(true);
      let release: (value: typeof resource) => void = () => {
        throw new Error('Read has not started');
      };
      readResource.mockImplementation(
        () =>
          new Promise((resolve) => {
            release = resolve;
          }),
      );
      const pending = active.readAppResource('pencil', 'get_screenshot', 'ui://canvas');
      await vi.waitFor(() => expect(readResource).toHaveBeenCalledTimes(2));
      await active.dispose();
      release(resource);
      await expect(pending).rejects.toThrow('retired MCP runtime');
    });

    it('rejects tools outside the current session configuration', async () => {
      const active = await session(fakePi().pi);

      await expect(active.invokeTool('missing', {})).rejects.toThrow(
        'not available in the current session configuration',
      );
    });
  });

  describe('the tool surface', () => {
    // MCP owns its wrappers and nothing else. The rival registers first, so a
    // restriction that rebuilt the list from the whole inventory instead of
    // filtering what it was handed would hand the rival's tool back.
    it('never restores a tool another owner is hiding', async () => {
      const fake = fakePi();
      const surface = toolSurfaceFor(fake.pi);
      const rival = surface.register({
        source: 'rival',
        restrict: (incoming) => incoming.filter((name) => name !== 'read'),
      });
      const active = await newSession(fake.pi);
      active.bindToolSurface(surface);
      await active.install();
      await active.start();
      emitState({ serverName: 'pencil', state: 'connected' });
      await vi.waitFor(() => expect(fake.activeTools()).toEqual(['pencil_get_screenshot']));

      active.setEnabled('pencil', false);
      expect(fake.activeTools()).toEqual([]);
      active.setEnabled('pencil', true);
      expect(fake.activeTools()).toEqual(['pencil_get_screenshot']);

      rival.dispose();
      expect(fake.activeTools()).toEqual(['read', 'pencil_get_screenshot']);
    });

    // Nothing is snapshotted, so letting the restriction go is the whole restore.
    it('gives every wrapper back when the session unbinds', async () => {
      const fake = fakePi();
      const { active, unbind } = await sessionWithSurface(fake.pi);
      await active.install();
      await active.start();
      emitState({ serverName: 'pencil', state: 'connected' });
      await vi.waitFor(() => expect(fake.activeTools()).toContain('pencil_get_screenshot'));
      active.setEnabled('pencil', false);
      expect(fake.activeTools()).toEqual(['read']);

      unbind();

      expect(fake.activeTools()).toEqual(['read', 'pencil_get_screenshot']);
    });
  });
  describe('listResources', () => {
    async function startedSession() {
      const { pi } = fakePi();
      const active = await session(pi);
      await active.install();
      await active.start();
      return active;
    }

    it('keeps a shared miss through its own lazy connection events', async () => {
      const active = await startedSession();
      ensureConnected.mockImplementationOnce(async () => {
        emitState({ serverName: 'pencil', state: 'connecting' });
        emitState({ serverName: 'pencil', state: 'connected' });
        return { callTool, listTools, listResources };
      });
      await Promise.all(Array.from({ length: 50 }, () => active.listResources('pencil')));
      expect(listResources).toHaveBeenCalledOnce();
      await active.dispose();
    });

    it('shares concurrent reads and rejects a stale answer after reconnect', async () => {
      const active = await startedSession();
      let release!: () => void;
      listResources.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            release = () => resolve([]);
          }),
      );
      const reads = Promise.all([active.listResources('pencil'), active.listResources('pencil')]);
      await vi.waitFor(() => expect(listResources).toHaveBeenCalledOnce());
      emitState({ serverName: 'pencil', state: 'connected' });
      await active.listResources('pencil');
      release();
      await expect(reads).rejects.toThrow('retired');
      expect(await active.listResources('pencil')).toHaveLength(1);
      expect(listResources).toHaveBeenCalledTimes(2);
      await active.dispose();
    });

    it('lists a server resources once and serves the rest from cache', async () => {
      const active = await startedSession();

      expect(await active.listResources('pencil')).toEqual([{ uri: 'pencil://canvas', name: 'canvas' }]);
      await active.listResources('pencil');

      expect(listResources).toHaveBeenCalledTimes(1);
    });

    it.each(['refresh', 'access', 'replacement'] as const)('rejects a late resource list after %s', async (change) => {
      const active = await startedSession();
      let resolveLate!: (resources: never[]) => void;
      listResources.mockReturnValueOnce(
        new Promise<never[]>((resolve) => {
          resolveLate = resolve;
        }),
      );
      const old = active.listResources('pencil');
      await vi.waitFor(() => expect(listResources).toHaveBeenCalledOnce());
      if (change === 'access') {
        active.setEnabled('pencil', false);
        active.setEnabled('pencil', true);
      }
      if (change === 'replacement') await active.start();
      const fresh = await Promise.all(
        Array.from({ length: 50 }, () => active.listResources('pencil', { refresh: change === 'refresh' })),
      );
      resolveLate([]);
      await expect(old).rejects.toThrow('retired');
      expect(await active.listResources('pencil')).toEqual(fresh[0]);
      expect(fresh[0]).toHaveLength(1);
      expect(listResources).toHaveBeenCalledTimes(2);
    });

    it('re-dials when asked to refresh', async () => {
      const active = await startedSession();
      await active.listResources('pencil');

      await active.listResources('pencil', { refresh: true });

      expect(listResources).toHaveBeenCalledTimes(2);
    });

    // A server without a resources capability rejects; remembering that as "none"
    // would make the pane permanently empty for the rest of the session.
    it('does not cache a failure', async () => {
      const active = await startedSession();
      listResources.mockRejectedValueOnce(new Error('method not found'));

      await expect(active.listResources('pencil')).rejects.toThrow('method not found');
      await active.listResources('pencil');

      expect(listResources).toHaveBeenCalledTimes(2);
    });

    it('counts them in the snapshot', async () => {
      const active = await startedSession();

      await active.listResources('pencil');

      expect(active.getSnapshot().servers[0].resourceCount).toBe(1);
    });

    it('says so when the runtime has not started', async () => {
      const { pi } = fakePi();

      await expect((await session(pi)).listResources('pencil')).rejects.toThrow('has not started yet');
    });

    it('forgets what it listed when the runtime is rebuilt', async () => {
      const active = await startedSession();
      await active.listResources('pencil');

      await active.start();
      await active.listResources('pencil');

      expect(listResources).toHaveBeenCalledTimes(2);
    });
  });

  describe('onChange', () => {
    it('announces a server folding in, and stops once disposed', async () => {
      const { pi } = fakePi();
      const active = await session(pi);
      const listener = vi.fn();
      await active.install();
      await active.start();
      const unsubscribe = active.onChange(listener);

      emitState({ serverName: 'pencil', state: 'connected' });
      await vi.waitFor(() => expect(listener).toHaveBeenCalled());
      unsubscribe();
      active.setEnabled('pencil', false);

      expect(listener).toHaveBeenCalledTimes(1);
    });

    // The emit runs inside the continuation that folds a server into Pi's tool set;
    // a listener throw escaping it would silently cost the session its tools.
    it('folds a server in even when a listener throws', async () => {
      const { pi, activeTools } = fakePi();
      const active = await session(pi);
      await active.install();
      await active.start();
      active.onChange(() => {
        throw new Error('render failed');
      });

      emitState({ serverName: 'pencil', state: 'connected' });

      await vi.waitFor(() => expect(activeTools()).toEqual(['read', 'pencil_get_screenshot']));
    });

    it('reports a listener failure rather than dropping it', async () => {
      const { pi } = fakePi();
      const active = await session(pi);
      await active.install();
      await active.start();
      active.onChange(() => {
        throw new Error('render failed');
      });

      emitState({ serverName: 'pencil', state: 'connected' });
      await vi.waitFor(() => expect(active.getDiagnostics()).toHaveLength(1));

      expect(active.getDiagnostics()[0]).toContain('render failed');
    });

    // A fault that recurs on every repaint must not grow the list forever.
    it('records a repeated listener failure once', async () => {
      const { pi } = fakePi();
      const active = await session(pi);
      await active.install();
      await active.start();
      active.onChange(() => {
        throw new Error('render failed');
      });

      emitState({ serverName: 'pencil', state: 'connected' });
      await vi.waitFor(() => expect(active.getDiagnostics()).toHaveLength(1));
      active.setEnabled('pencil', false);
      active.setEnabled('pencil', true);

      expect(active.getDiagnostics()).toHaveLength(1);
    });
  });

  describe('dispose', () => {
    it('tears the container down', async () => {
      const { pi } = fakePi();
      const active = await session(pi);
      await active.install();
      await active.start();

      await active.dispose();

      await expect(active.reauthorize('pencil')).rejects.toThrow('has not started yet');
    });
  });

  it('builds no container when the repository declares no servers', async () => {
    writeRepoConfig({});
    const { pi } = fakePi();
    const active = await session(pi);
    await active.install();

    await active.start();

    expect(createProxyContainer).not.toHaveBeenCalled();
  });
});
