import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';

import { createHarnessSessionAsync } from '@agimon-ai/po-config/harnessStore';
import { PO_CHILD_SESSION_MCP_TOOL_SERVICE, type PoChildSessionTool } from '@agimon-ai/po-core/childSession';
import {
  PO_CODEMODE_CONTRACT,
  PO_CODEMODE_SERVICE,
  type PoCodemodeNamespace,
  type PoCodemodeService,
} from '@agimon-ai/po-core/codemode';
import { CONTEXT_TOOL_WARNINGS_STATUS_KEY, parseContextToolWarnings } from '@agimon-ai/po-core/contextApi';
import {
  PoHeadlessHost,
  type PoHeadlessActivity,
  type PoHeadlessCommand,
  type PoHeadlessExecutionContext,
  type PoHeadlessHostService,
  type PoHeadlessResource,
  type PoHeadlessTool,
  type PoHeadlessToolRestriction,
} from '@agimon-ai/po-core/headless';
import { type PoMcpProjection, type PoMcpProjectionResolverService } from '@agimon-ai/po-core/mcpProjection';
import { PO_MCP_SESSION_ENV_VAR } from '@agimon-ai/po-core/mcpSession';
import { PO_MCP_STATUS_CONTRACT } from '@agimon-ai/po-core/mcpStatus';
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-core/platform';
import { PoServerScope, type PoServerHostService } from '@agimon-ai/po-core/serverPlugin';
import { PO_ENVIRONMENT_CONTRACT, type SessionEnvironment } from '@agimon-ai/po-environment/contract';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { PO_MCP_CONTRACT, type PoMcpService } from '@agimon-ai/po-session/mcpOutbound';
import { PO_ENVIRONMENT_MCP_CONTRACT } from '@agimon-ai/po-vault';
import { Exit, Logger, Tracer } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { serverPlugin as mcpServerPlugin } from '../generated/server';
import { PO_MCP_SESSION_SERVERS_CONTRACT } from '../src/exports/sessionServers';
import sessionMcp from '../src/extensions/workspaces/sessions/(backend)/tool/session_mcp.mcp';
import { PO_MCP_PROJECTION_RESOLVER_CONTRACT } from '../src/schemas/mcpProjectionResolver';
import { MCP_HEADLESS_TOOLS_SERVICE, type McpHeadlessToolCatalog } from '../src/services/mcpHeadlessTools';
import * as mcpRunner from '../src/services/mcpRunner';
import type { McpRuntimeOptions } from '../src/services/mcpRuntime';
import { MCP_SESSION_TOOLS_SERVICE, type McpSessionToolsService } from '../src/services/mcpSessionTools';
import { sessionConfigEnvironment } from '../src/services/sessionConfig';
import {
  MCP_SESSION_APPROVAL_STATUS_KEY,
  MCP_SESSION_AUTH_STATUS_KEY,
  parseMcpSessionApprovalStatus,
  parseMcpSessionAuthStatus,
} from '../src/types/webMcp';
import { path } from './hostPath';
import { createMcpVault, environmentOwner } from './mcpVault';

const mock = vi.hoisted(() => ({
  start: vi.fn(),
  dispose: vi.fn(),
  ensureConnected: vi.fn(),
  disconnect: vi.fn(),
  connect: vi.fn(),
  remove: vi.fn(),
  callTool: vi.fn(),
  clearToken: vi.fn(),
  preview: vi.fn(),
  options: [] as McpRuntimeOptions[],
}));

vi.mock('../src/services/vaultTokenStore', () => ({
  VaultTokenStore: class {
    keyOf = () => 'user/example';
    read = vi.fn();
    write = vi.fn();
    clear = mock.clearToken;
    sharing = vi.fn();
    preview = mock.preview;
    previewFallback = vi.fn();
  },
}));
vi.mock('../src/services/mcpRuntime', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/services/mcpRuntime')>()),
  readCatalogWithDiagnostics: () => ({ servers: [] }),
  McpRuntimeOwner: class {
    private live = false;
    private readonly services = {
      clientManager: {
        ensureConnected: mock.ensureConnected,
        disconnectServer: mock.disconnect,
        connectToServer: mock.connect,
        removeServer: mock.remove,
        getServerUrl: () => 'https://example.test/mcp',
        getServerRequestTimeout: () => 500,
      },
    };
    async start(options: McpRuntimeOptions) {
      mock.options.push(options);
      await mock.start();
      this.live = true;
    }
    getServices() {
      return this.live ? this.services : undefined;
    }
    isCurrent(services: unknown) {
      return this.live && services === this.services;
    }
    async dispose() {
      this.live = false;
      await mock.dispose();
    }
  },
}));

const cleanups: Array<() => void | Promise<void>> = [];
let root: string;

beforeEach(() => {
  vi.clearAllMocks();
  mock.options.length = 0;
  mock.preview.mockReset();
  mock.start.mockResolvedValue(undefined);
  mock.dispose.mockResolvedValue(undefined);
  mock.disconnect.mockResolvedValue(undefined);
  mock.connect.mockResolvedValue(undefined);
  mock.remove.mockResolvedValue(undefined);
  mock.callTool.mockResolvedValue({ content: [{ type: 'text', text: 'ok' }] });
  mock.ensureConnected.mockResolvedValue({
    callTool: mock.callTool,
    listTools: async () => [{ name: 'ping', description: 'Ping upstream', inputSchema: { type: 'object' } }],
  });
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-mcp-server-'));
  fs.writeFileSync(
    path.join(root, '.mcp.json'),
    JSON.stringify({
      mcpServers: { example: { command: 'unused-fixture' }, pending: { command: 'unused-fixture' } },
    }),
  );
});

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  fs.rmSync(root, { recursive: true, force: true });
});

async function setup(
  enabled = true,
  projection?: PoMcpProjection,
  managed = false,
  cwd = root,
  resolver?: PoMcpProjectionResolverService,
  codemode = false,
  selection?: SessionEnvironment,
  /** A host that reports selection readiness, as the real headless host does. Omitted means no readiness API. */
  readiness?: { ready: boolean; onNotice?: (message: string) => void },
  logger?: Logger.Logger<unknown, void>,
) {
  const statuses: Record<string, string> = {};
  const environment = sessionConfigEnvironment({
    enabled,
    repoRoot: root,
    stagingDirectory: path.join(root, 'staging'),
  });
  if (managed) delete environment[PO_MCP_SESSION_ENV_VAR];
  if (managed && projection)
    await createHarnessSessionAsync(
      createNodePlatform().env(root),
      {
        root,
        preset: 'po',
        domains: ['initial'],
        layers: [],
        profileEnvironment: {},
        skillDirectories: [],
        agentDirectories: [],
        additionalDirectories: [],
        childExtensions: [],
        pluginDirectories: [],
        allowProtectedWrites: false,
        agents: false,
        mcp: enabled,
        mcpProjection: projection,
      },
      { directory: root, environment, pid: process.pid },
      BACKGROUND_CONTEXT,
      path,
    );
  const entries: Array<{ type: string; customType: string; data: unknown }> = [];
  const execution = {
    cwd,
    repoRoot: root,
    sessionId: crypto.randomUUID(),
    selection: { preset: 'po', activeLayers: [], domains: ['initial'] },
    environment,
    client: {
      notify: vi.fn(),
      request: vi.fn(),
      setStatus: vi.fn((key: string, value?: string) => {
        if (value === undefined) delete statuses[key];
        else statuses[key] = value;
      }),
    },
    session: {
      appendCustomEntry: vi.fn(async (customType: string, data: unknown) => {
        entries.push({ type: 'custom', customType, data });
      }),
      async *entriesNewestFirst(query?: { customType?: string; limit?: number }) {
        const matches = entries.filter((entry) => entry.customType === query?.customType).reverse();
        yield* matches.slice(0, query?.limit);
      },
    },
  } as unknown as PoHeadlessExecutionContext;
  const resources: PoHeadlessResource[] = [];
  const activities: PoHeadlessActivity[] = [];
  const commands: PoHeadlessCommand[] = [];
  const tools: PoHeadlessTool[] = [];
  const managementTools: PoHeadlessTool[] = [];
  const restrictions: Array<PoHeadlessToolRestriction & { dispose: ReturnType<typeof vi.fn> }> = [];
  const registration = () => ({ mounted: true, dispose: vi.fn() });
  const registerMethod = vi.fn((_definition: { service: string; method: string }) => registration());
  const selectionListeners = new Set<(selection: PoHeadlessExecutionContext['selection']) => void | Promise<void>>();
  const host = {
    context: execution,
    assertActive: vi.fn(),
    ...(readiness ? { inspectCapabilities: () => ({ ready: readiness.ready, capabilities: [] }) } : {}),
    subscribeSelection: (listener: (selection: PoHeadlessExecutionContext['selection']) => void | Promise<void>) => {
      selectionListeners.add(listener);
      return () => selectionListeners.delete(listener);
    },
    registerResource: (value: PoHeadlessResource) => {
      resources.push(value);
      return registration();
    },
    registerActivity: (value: PoHeadlessActivity) => {
      activities.push(value);
      return registration();
    },
    registerCommand: (value: PoHeadlessCommand) => {
      commands.push(value);
      return registration();
    },
    registerToolRestriction: (value: PoHeadlessToolRestriction) => {
      const entry = { ...value, dispose: vi.fn() };
      restrictions.push(entry);
      // The headless host blocks dispatch synchronously until it applies new restrictions.
      if (readiness) readiness.ready = false;
      return entry;
    },
    registerTool: (value: PoHeadlessTool) => {
      const target = value.name === 'mcp_test_server' ? managementTools : tools;
      target.push(value);
      return {
        dispose: () => {
          const index = target.indexOf(value);
          if (index !== -1) target.splice(index, 1);
        },
      };
    },
  } as unknown as PoHeadlessHostService;
  const globalScope = await PoServerScope.open('host');
  cleanups.push(() => globalScope.dispose());
  const scope = await PoServerScope.open('session', globalScope);
  await scope.bind(PO_ENVIRONMENT_MCP_CONTRACT, createMcpVault(), environmentOwner);
  if (selection)
    await scope.bind(
      PO_ENVIRONMENT_CONTRACT,
      { ...selection, forCaller: () => selection } as SessionEnvironment,
      environmentOwner,
    );
  cleanups.push(() => scope.dispose());
  const context = scope;
  await scope.serve({
    host: {
      scope: 'session',
      context: {
        homeDirectory: root,
        workspaceRoot: managed ? root : undefined,
        ...(readiness?.onNotice ? { onNotice: readiness.onNotice } : {}),
      },
      registerApi: registration,
      registerMethod,
    } as unknown as PoServerHostService,
    platform: {
      ...createNodePlatform({ homeDirectory: root }),
      ...(logger
        ? {
            telemetry: {
              tracer: Tracer.nativeTracer,
              logger,
              endpointSource: 'none' as const,
              flush: async () => undefined,
            },
          }
        : {}),
    },
  });
  await scope.bind(PoHeadlessHost, host);
  if (resolver) await scope.bind(PO_MCP_PROJECTION_RESOLVER_CONTRACT, resolver);
  const disposeNamespace = vi.fn();
  const registerNamespace = vi.fn((_source: string, _namespace: PoCodemodeNamespace) => ({
    dispose: disposeNamespace,
  }));
  if (codemode) await scope.bind(PO_CODEMODE_CONTRACT, { register: registerNamespace } as unknown as PoCodemodeService);
  await scope.install([mcpServerPlugin]);
  cleanups.push(async () => {
    if (!scope.disposed) await scope.uninstall([mcpServerPlugin.name]);
  });
  const start = async () => {
    // The host starts every registered activity (the session API mount and the MCP runtime), as a session does.
    const stops: Array<() => void | Promise<void>> = [];
    for (const activity of activities) stops.push(await activity.start(execution));
    let stopped = false;
    const stopOnce = async () => {
      if (!stopped) {
        stopped = true;
        for (const stop of stops.toReversed()) await stop();
      }
    };
    cleanups.push(stopOnce);
    return stopOnce;
  };
  const service = () => context.lookup(MCP_SESSION_TOOLS_SERVICE) as McpSessionToolsService;
  const childTool = () => context.lookup(PO_CHILD_SESSION_MCP_TOOL_SERVICE) as PoChildSessionTool | undefined;
  const select = async (domains: readonly string[], preset = 'po') => {
    const selection = { preset, activeLayers: [], domains };
    for (const listener of selectionListeners) await listener(selection);
  };
  // The host marks the selection applied, then tells listeners, as HeadlessHostSelection does.
  const becomeReady = async () => {
    if (readiness) readiness.ready = true;
    for (const listener of selectionListeners) await listener(execution.selection);
  };
  return {
    context,
    bindResolver: (value: PoMcpProjectionResolverService) => scope.bind(PO_MCP_PROJECTION_RESOLVER_CONTRACT, value),
    execution,
    entries,
    dispose: () => scope.dispose(),
    registerNamespace,
    disposeNamespace,
    registerMethod,
    statuses,
    resources,
    command: commands[0]!,
    tools,
    managementTools,
    selectHelp: async (enabled: boolean) => {
      const selection = { ...execution.selection, state: { mode: enabled ? ['help'] : [] } };
      for (const listener of selectionListeners) await listener(selection);
    },
    restrictions,
    tool: (context.lookup(MCP_HEADLESS_TOOLS_SERVICE) as McpHeadlessToolCatalog).get('mcp_use')!,
    start,
    service,
    childTool,
    select,
    becomeReady,
  };
}

async function connected(logger?: Logger.Logger<unknown, void>) {
  const current = await setup(true, undefined, false, root, undefined, false, undefined, undefined, logger);
  const stop = await current.start();
  await vi.waitFor(() => expect(mock.options).toHaveLength(1));
  await mock.options[0]!.beforeDispatch?.('example', { url: 'https://example.test/mcp' });
  mock.options[0]!.onServerStateChange?.({ serverName: 'example', state: 'connected' });
  await vi.waitFor(() => expect(current.service().snapshot()).toHaveLength(1));
  return { ...current, stop };
}

describe('MCP server plugin contracts', () => {
  it('does not start domain projection when the generation refuses admission', async () => {
    const projection: PoMcpProjection = {
      version: 1,
      enabled: true,
      fingerprint: 'initial',
      repoRoot: root,
      stagingDirectory: path.join(root, 'stage'),
      sources: [],
    };
    const resolve = vi.fn(async () => ({ projection, cleanup: async () => {} }));
    const current = await setup(true, projection, true, root, { resolve });
    await current.start();
    resolve.mockClear().mockRejectedValueOnce(new Error('Domain projection inputs are unavailable.'));
    const runExit = vi.fn(async () => Exit.die(new Error('generation reloading')));
    const runner = vi.spyOn(mcpRunner, 'resolveMcpRunner').mockReturnValue({ runExit });
    try {
      await current.select(['changed']);
      await vi.waitFor(() => expect(runExit).toHaveBeenCalled());
      expect(resolve).not.toHaveBeenCalled();
      expect(current.tools).toEqual([]);
    } finally {
      runner.mockRestore();
    }
  });
  it.each(['supersede', 'stop'])('cleans a late projection once after %s without blocking', async (action) => {
    const projection: PoMcpProjection = {
      version: 1,
      enabled: true,
      fingerprint: 'initial',
      repoRoot: root,
      stagingDirectory: path.join(root, 'stage'),
      sources: [],
    };
    let release!: () => void;
    const stalled = new Promise<void>((done) => {
      release = done;
    });
    const lateCleanup = vi.fn(async () => {});
    const resolve = vi.fn(async (domains: readonly string[]) => {
      if (domains.includes('slow')) {
        await stalled;
        return { projection, cleanup: lateCleanup };
      }
      return { projection, cleanup: async () => {} };
    });
    const current = await setup(true, projection, true, root, { resolve });
    const stop = await current.start();
    const slow = current.select(['slow']);
    try {
      await vi.waitFor(() => expect(resolve).toHaveBeenCalledWith(['slow']));
      if (action === 'stop') await stop();
      else await current.select(['new']);
      await slow;
      expect(lateCleanup).not.toHaveBeenCalled();
    } finally {
      release();
    }
    await vi.waitFor(() => expect(lateCleanup).toHaveBeenCalledOnce());
    await stop();
    expect(lateCleanup).toHaveBeenCalledOnce();
    expect(current.tools).toEqual([]);
    expect(mock.start).not.toHaveBeenCalled();
  });
  it('publishes the trusted registration service at session scope and fences it outside the runtime lifetime', async () => {
    const current = await setup();
    const servers = current.context.resolve(PO_MCP_SESSION_SERVERS_CONTRACT);
    expect(servers).toBeDefined();
    const input = {
      name: 'example',
      url: 'https://example.test/mcp',
      apiKey: { mode: 'bearer' as const, value: 'test-key' },
    };
    await expect(servers!.register(input)).rejects.toThrow('not started');
    const stop = await current.start();
    await expect(servers!.register(input)).rejects.toThrow('already in use');
    await stop();
    await expect(servers!.register(input)).rejects.toThrow('not started');
  });

  it('provides isolated identity-owned handles that survive establishment signal completion and retire on unload', async () => {
    const current = await setup();
    const mcp = current.context.resolve<PoMcpService>(PO_MCP_CONTRACT)!;
    expect(mcp).toBeDefined();
    const signal = new AbortController();
    const input = { name: 'temporary', url: 'http://127.0.0.1:49123/mcp' };
    await expect(mcp.register(input)).rejects.toThrow('not started');
    await current.start();
    const registration = await mcp.register(input, signal.signal);
    signal.abort();
    expect(registration.snapshot()).toEqual({ name: 'temporary', status: 'connected', tools: ['ping'] });
    await expect(registration.invoke('ping', {})).resolves.toMatchObject({ content: [{ type: 'text', text: 'ok' }] });
    const other = await setup();
    await other.start();
    const sibling = other.context.resolve<PoMcpService>(PO_MCP_CONTRACT)!;
    expect(sibling).not.toBe(mcp);
    const siblingHandle = await sibling.register(input);
    await current.dispose();
    expect(current.context.resolve(PO_MCP_CONTRACT)).toBeUndefined();
    await expect(registration.invoke('ping')).rejects.toThrow();
    await expect(mcp.register(input)).rejects.toThrow();
    await expect(registration.dispose()).resolves.toBeUndefined();
    expect(siblingHandle.snapshot().tools).toEqual(['ping']);
    await siblingHandle.dispose();
    await siblingHandle.dispose();
    expect(siblingHandle.snapshot().tools).toEqual([]);
  });

  it('withdraws the shared contract and awaits connection cleanup even without an activity disposer', async () => {
    const current = await setup();
    await current.start();
    const mcp = current.context.resolve<PoMcpService>(PO_MCP_CONTRACT)!;
    const handle = await mcp.register({ name: 'temporary', url: 'http://127.0.0.1:49123/mcp' });
    let release!: () => void;
    mock.dispose.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    let closed = false;
    const closing = current.dispose().then(() => {
      closed = true;
    });
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    expect(closed).toBe(false);
    await expect(handle.invoke('ping')).rejects.toThrow();
    release();
    await closing;
    expect(current.context.resolve(PO_MCP_CONTRACT)).toBeUndefined();
  });

  it('awaits an already-removing registration when the provider unloads', async () => {
    const current = await setup();
    await current.start();
    const handle = await current.context
      .resolve<PoMcpService>(PO_MCP_CONTRACT)!
      .register({ name: 'temporary', url: 'http://127.0.0.1:49123/mcp' });
    let release!: () => void;
    mock.remove.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    const removing = handle.dispose();
    let closed = false;
    const closing = current.dispose().then(() => {
      closed = true;
    });
    await vi.waitFor(() => expect(mock.dispose).toHaveBeenCalled());
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(closed).toBe(false);
    release();
    await Promise.all([removing, closing]);
    expect(closed).toBe(true);
  });
  it('gates test-server namespace discovery on Help without reconnecting ordinary MCP servers', async () => {
    const current = await setup(true, undefined, false, root, undefined, true);
    await current.start();
    await vi.waitFor(() => expect(mock.options).toHaveLength(1));
    expect(current.managementTools).toHaveLength(1);
    expect(current.managementTools[0]).toMatchObject({
      name: 'mcp_test_server',
      mainAgentOnly: true,
      when: { state: { mode: 'help' }, attribution: { kind: 'mode', name: 'help' } },
    });
    const disposalsBeforeHelp = mock.dispose.mock.calls.length;
    await current.selectHelp(true);
    expect(current.registerNamespace.mock.calls.map(([, namespace]) => namespace.name)).toEqual(['mcp', 'mcpTest']);
    const testNamespace = current.registerNamespace.mock.calls[1]![1];
    const members = testNamespace.bind({
      sessionId: current.execution.sessionId,
      caller: 'main',
      signal: new AbortController().signal,
      onDispose: vi.fn(),
    });
    const list = members.list as () => Promise<unknown>;
    await expect(list()).resolves.toEqual([]);
    const managementRestriction = current.restrictions.find((entry) =>
      entry.excludedTools?.includes('mcp_test_server'),
    )!;
    expect(managementRestriction).toBeDefined();
    expect(managementRestriction.reason).toBe('superseded');
    expect(managementRestriction.dispose).not.toHaveBeenCalled();
    await current.selectHelp(false);
    expect(managementRestriction.dispose).toHaveBeenCalledOnce();
    expect(current.disposeNamespace).toHaveBeenCalledOnce();
    await expect(list()).rejects.toThrow('Help mode');
    expect(() =>
      testNamespace.bind({ sessionId: 'foreign', signal: new AbortController().signal, onDispose: vi.fn() }),
    ).not.toThrow();
    expect(mock.options).toHaveLength(1);
    expect(mock.dispose).toHaveBeenCalledTimes(disposalsBeforeHelp);
    await current.selectHelp(true);
    expect(current.registerNamespace.mock.calls.map(([, namespace]) => namespace.name)).toEqual([
      'mcp',
      'mcpTest',
      'mcpTest',
    ]);
    expect(mock.options).toHaveLength(1);
  });

  it('keeps direct test management Help-gated without code mode and off the remote MCP facet', async () => {
    const current = await setup();
    await current.start();
    await vi.waitFor(() => expect(mock.options).toHaveLength(1));
    const tool = current.managementTools[0]!;
    await expect(tool.execute('list', { action: 'list' }, undefined, undefined, current.execution)).rejects.toThrow(
      'Help mode',
    );
    await current.selectHelp(true);
    await expect(
      tool.execute('list', { action: 'list' }, undefined, undefined, current.execution),
    ).resolves.toMatchObject({ content: [{ type: 'text', text: '[]' }] });
    expect(current.restrictions).toEqual([]);
    const remoteEntry = await fs.promises.readFile(new URL('../generated/mcp.ts', import.meta.url), 'utf8');
    expect(remoteEntry).not.toContain('mcp_test_server');
    expect(remoteEntry).not.toContain('mcpTest');
  });

  it('publishes pooled catalogs even when every discovery slot is dialing', async () => {
    const names = Array.from({ length: 10 }, (_, index) => 'docs' + index);
    const mcpServers = Object.fromEntries(
      names.map((name) => [name, { type: 'http', url: 'https://example.test/' + name }]),
    );
    fs.writeFileSync(path.join(root, '.mcp.json'), JSON.stringify({ mcpServers }));
    const connectedNames = new Set<string>();
    mock.ensureConnected.mockImplementation(async (name: string) => {
      if (!connectedNames.has(name)) {
        connectedNames.add(name);
        mock.options[0]?.onServerStateChange?.({ serverName: name, state: 'connected' });
      }
      return { callTool: mock.callTool, listTools: async () => [{ name: 'ping', inputSchema: { type: 'object' } }] };
    });
    const current = await setup(true, undefined, false, root, undefined, true);
    await current.start();
    await vi.waitFor(() =>
      expect(current.tools.map((tool) => tool.name).sort()).toEqual(names.map((name) => name + '_ping')),
    );
  });

  it('auto-discovers pooled lazy servers on start and refreshes tools via /mcp connect', async () => {
    const emitted = new Set<string>();
    mock.ensureConnected.mockImplementation(async (name: string) => {
      if (!emitted.has(name)) {
        emitted.add(name);
        mock.options[0]?.onServerStateChange?.({ serverName: name, state: 'connected' });
      }
      return {
        callTool: mock.callTool,
        listTools: async () => [{ name: 'ping', description: 'Ping upstream', inputSchema: { type: 'object' } }],
      };
    });
    const current = await setup(true, undefined, false, root, undefined, true);
    await current.start();
    await vi.waitFor(() => expect(mock.options).toHaveLength(1));
    expect(mock.options[0]?.lazy).toBe(true);
    await vi.waitFor(() => expect(mock.ensureConnected).toHaveBeenCalledWith('example'));
    await vi.waitFor(() => expect(mock.ensureConnected).toHaveBeenCalledWith('pending'));
    await vi.waitFor(() => expect(current.tools.map((tool) => tool.name)).toContain('example_ping'));
    const namespace = current.registerNamespace.mock.calls[0]![1];
    const bind = (caller: 'child' | 'main') =>
      namespace.bind({
        sessionId: current.execution.sessionId,
        caller,
        signal: new AbortController().signal,
        onDispose: vi.fn(),
      }) as { servers(): Promise<string[]>; connect(name: string): Promise<string[]> };
    const main = bind('main');
    await expect(main.servers()).resolves.toContain('example');
    await expect(bind('child').connect('example')).rejects.toThrow('main agent');
    await expect(main.connect('unknown')).rejects.toThrow('unavailable');
    const callsBeforeUnknown = mock.ensureConnected.mock.calls.length;
    await current.command.execute('connect unknown', current.execution);
    expect(mock.ensureConnected).toHaveBeenCalledTimes(callsBeforeUnknown);
    mock.ensureConnected.mockImplementationOnce(async () => ({
      callTool: mock.callTool,
      listTools: async () => [
        { name: 'ping', description: 'Ping upstream', inputSchema: { type: 'object' } },
        { name: 'pong', description: 'Pong upstream', inputSchema: { type: 'object' } },
      ],
    }));
    await current.command.execute('connect example', current.execution);
    await vi.waitFor(() => expect(current.tools.map((tool) => tool.name)).toContain('example_pong'));
    expect(namespace.declarations).toContain('readonly example:');
    expect(Object.keys(namespace.approval ?? {})).toEqual(
      expect.arrayContaining(['example.ping', 'example.pong', 'pending.ping']),
    );
    await current.dispose();
  });

  it('auto-discovers pooled servers again after reload and environment changes and clears empty restrictions', async () => {
    let environmentListener: (() => void) | undefined;
    let generation = 1;
    const selection = {
      current: async () => ({ profile: { id: 'dev' }, generation }),
      subscribe: (listener: () => void) => {
        environmentListener = listener;
        return () => {
          if (environmentListener === listener) environmentListener = undefined;
        };
      },
    } as unknown as SessionEnvironment;
    const emitted = new Set<string>();
    mock.ensureConnected.mockImplementation(async (name: string) => {
      const generation = mock.options.length;
      const key = `${generation}:${name}`;
      if (!emitted.has(key)) {
        emitted.add(key);
        mock.options.at(-1)?.onServerStateChange?.({ serverName: name, state: 'connected' });
      }
      return {
        callTool: mock.callTool,
        listTools: async () => [{ name: 'ping', description: 'Ping upstream', inputSchema: { type: 'object' } }],
      };
    });
    const current = await setup(true, undefined, false, root, undefined, true, selection);
    await current.start();
    await vi.waitFor(() => expect(current.tools.map((tool) => tool.name)).toContain('example_ping'));
    expect(current.restrictions.at(-1)).toMatchObject({ excludedTools: ['example_ping', 'pending_ping'] });

    // Environment change triggers a fresh runtime and re-discovers pooled servers automatically.
    const startsBefore = mock.options.length;
    generation = 2;
    environmentListener?.();
    await vi.waitFor(() => expect(mock.options.length).toBeGreaterThan(startsBefore));
    await vi.waitFor(() => expect(current.tools.map((tool) => tool.name)).toContain('example_ping'));

    // Reload triggers a fresh runtime and re-discovers pooled servers automatically.
    const startsBeforeReload = mock.options.length;
    await current.command.execute('reload', current.execution);
    await vi.waitFor(() => expect(mock.options.length).toBeGreaterThan(startsBeforeReload));
    await vi.waitFor(() => expect(current.tools.map((tool) => tool.name)).toContain('example_ping'));

    // When all tools retire on stop, no empty restriction is ever registered and every restriction is disposed.
    await current.dispose();
    expect(current.restrictions.length).toBeGreaterThan(0);
    expect(current.restrictions.every((entry) => (entry.excludedTools?.length ?? 0) > 0)).toBe(true);
    expect(current.restrictions.every((entry) => entry.dispose.mock.calls.length > 0)).toBe(true);
  });

  it('optionally registers the MCP namespace alongside direct tools and disposes its registration', async () => {
    const current = await setup(true, undefined, false, root, undefined, true);
    expect(current.registerNamespace).toHaveBeenCalledOnce();
    expect(current.registerNamespace).toHaveBeenCalledWith(
      '@agimon-ai/po-mcp',
      expect.objectContaining({ name: 'mcp' }),
    );
    const namespace = current.registerNamespace.mock.calls[0]![1];
    await current.start();
    await vi.waitFor(() => expect(mock.options).toHaveLength(1));
    mock.options[0]!.onServerStateChange?.({ serverName: 'example', state: 'connected' });
    await vi.waitFor(() => expect(current.tools).toHaveLength(1));
    expect(namespace.declarations).toContain('readonly example:');
    // With code mode bound, the namespace reaches the tool, so its direct declaration leaves the model's context.
    expect(current.restrictions.at(-1)).toMatchObject({ excludedTools: ['example_ping'] });
    const controller = new AbortController();
    const members = namespace.bind({
      sessionId: current.execution.sessionId,
      signal: controller.signal,
      onDispose: vi.fn(),
    });
    // An unannotated tool counts as destructive: code mode gates its typed member, and `call` refuses it.
    expect(Object.keys(namespace.approval ?? {})).toEqual(['example.ping']);
    expect(current.tools[0]!.approval).toMatchObject({ requirement: 'ask' });
    const call = members.call as (server: string, tool: string) => Promise<unknown>;
    await expect(call('example', 'ping')).rejects.toThrow('Use mcp.example.ping(args)');
    const typed = (members.example as { ping(): Promise<unknown> }).ping;
    await expect(typed()).resolves.toEqual({ text: 'ok', images: [] });
    current.service().approval!.setSessionAutoApprove(true);
    await expect(call('example', 'ping')).resolves.toEqual({ text: 'ok', images: [] });
    await current.tools[0]!.execute('direct', {}, undefined, undefined, current.execution);
    expect(mock.callTool).toHaveBeenCalledTimes(3);
    expect(mock.options).toHaveLength(1);
    const service = current.service();
    await current.dispose();
    expect(current.disposeNamespace).toHaveBeenCalledOnce();
    expect(current.restrictions.at(-1)!.dispose).toHaveBeenCalled();
    expect(service.snapshot()).toEqual([]);
    expect(namespace.declarations).not.toContain('readonly example:');
  });

  it('keeps the MCP session and direct tools working without a codemode service', async () => {
    const current = await connected();
    expect(current.context.lookup(PO_CODEMODE_SERVICE)).toBeUndefined();
    expect(current.registerNamespace).not.toHaveBeenCalled();
    // The direct tools are the only way to reach a server here, so none is withdrawn.
    expect(current.restrictions).toEqual([]);
    await current.tools[0]!.execute('direct-only', {}, undefined, undefined, current.execution);
    expect(mock.callTool).toHaveBeenCalledOnce();
  });

  it('mounts every App method through the generated server plugin at session scope', async () => {
    const { registerMethod } = await setup();
    // The scope registers a level's surfaces in its own order; what matters is that every method mounts.
    expect(registerMethod.mock.calls.map(([method]) => `${method.service}.${method.method}`).sort()).toEqual(
      [
        'mcp.apps.open',
        'mcp.apps.activate',
        'mcp.apps.callTool',
        'mcp.apps.setState',
        'mcp.apps.followUp',
        'mcp.apps.close',
      ].sort(),
    );
  });

  it('keeps config out of the prompt and rejects tools before startup', async () => {
    const current = await setup();
    expect(current.resources.map((resource) => resource.name).sort()).toEqual([
      'codemode-how-to-mcp',
      'help-how-to-mcp',
    ]);
    const maintenance = current.resources.find((resource) => resource.name === 'help-how-to-mcp')!;
    expect(maintenance).toMatchObject({
      kind: 'skill',
      description: expect.any(String),
      when: { state: { mode: 'help' }, attribution: { kind: 'mode', name: 'help' } },
    });
    expect(maintenance.pinned).toBe(true);
    expect(await maintenance.read(current.execution)).toBe(
      await fs.promises.readFile(new URL('../src/prompts/help-how-to-mcp/SKILL.md', import.meta.url), 'utf8'),
    );
    // Code mode is always available, so its skill is never gated on Help.
    const codemode = current.resources.find((resource) => resource.name === 'codemode-how-to-mcp')!;
    expect(codemode).toMatchObject({ kind: 'skill', pinned: true, description: expect.any(String) });
    expect(codemode.when).toBeUndefined();
    expect(await codemode.read(current.execution)).toContain('## Servers and tools in this session');
    expect(current.tools).toEqual([]);
    expect(
      await current.tool.execute('call', { server: 'example', tool: 'ping' }, undefined, undefined, current.execution),
    ).toMatchObject({ isError: true, content: [{ text: expect.stringContaining('not started') }] });
    expect(mock.ensureConnected).not.toHaveBeenCalled();
    await current.command.execute('auth example', current.execution);
    expect(current.execution.client.notify).toHaveBeenLastCalledWith(
      expect.objectContaining({ body: expect.stringContaining('not started'), level: 'warning' }),
    );
  });

  it('refuses a replaced grant after dialing, withdraws the tool and never retries the action', async () => {
    const grant = { environmentId: 'dev', holderId: 'local', holder: 'device', generation: 1, revision: 1 };
    mock.preview.mockResolvedValue(grant);
    const current = await connected();
    const tool = current.tools[0]!;
    mock.ensureConnected.mockImplementationOnce(async () => {
      mock.preview.mockResolvedValue({ ...grant, revision: 2 });
      return { callTool: mock.callTool };
    });
    await expect(tool.execute('replace', {}, undefined, undefined, current.execution)).rejects.toThrow();
    expect(current.tools).toHaveLength(0);
    await vi.waitFor(() => expect(mock.options).toHaveLength(2));
    expect(mock.callTool).not.toHaveBeenCalled();
  });

  it('fences cached callbacks and approved replay across a switch back with unchanged domains', async () => {
    let generation = 1;
    let changed!: () => void;
    const stopListening = vi.fn();
    const selection = {
      current: async () => ({ profile: { id: 'dev' }, generation }),
      subscribe(listener: () => void) {
        changed = listener;
        return stopListening;
      },
      declareSettings: vi.fn(),
      setting: vi.fn(),
      useCredential: vi.fn(),
    } as unknown as SessionEnvironment;
    const current = await setup(true, undefined, false, root, undefined, false, selection);
    await current.start();
    await vi.waitFor(() => expect(mock.options).toHaveLength(1));
    const old = mock.options[0]!;
    mock.preview.mockResolvedValue({
      environmentId: 'default',
      holderId: 'Studio',
      holder: 'device',
      generation: 1,
      revision: 1,
    });
    await old.beforeDispatch!('example', { url: 'https://example.test/mcp' });
    old.onServerStateChange?.({ serverName: 'example', state: 'connected' });
    await vi.waitFor(() => expect(current.tools).toHaveLength(1));
    const tool = current.tools[0]!;
    const [saved] = await tool.approval!.resolve!([{ a: 1 }]);
    const [generic] = await current.tool.approval!.resolve!([{ server: 'example', tool: 'ping', arguments: { a: 1 } }]);
    const card = await tool.approval!.describe(saved);
    expect(card).toMatchObject({
      source: 'MCP',
      title: 'example: ping',
      details: [
        { label: 'Environment', value: 'dev' },
        { label: 'Provider account', value: 'Account not verified' },
        { label: 'Saved in', value: 'default' },
        { label: 'Vault device', value: 'Studio' },
        { label: 'Server', value: 'example' },
        { label: 'Tool', value: 'ping' },
      ],
      content: JSON.stringify({ a: 1 }, null, 2),
    });
    expect(await current.tool.approval!.describe(generic)).toEqual(card);
    const approval = current.service().approval!;
    const release = approval.grant('example_ping', {});
    generation = 3;
    changed();
    await vi.waitFor(() => expect(mock.options).toHaveLength(2));
    await expect(old.beforeDispatch!('example')).rejects.toThrow();
    old.onServerStateChange?.({ serverName: 'example', state: 'connected' });
    expect(current.tools).toHaveLength(0);
    mock.options[1]!.onServerStateChange?.({ serverName: 'example', state: 'connected' });
    await vi.waitFor(() => expect(current.tools).toHaveLength(1));
    expect(approval.consume('example_ping', {})).toBe(false);
    approval.grant('example_ping', {});
    release();
    expect(approval.consume('example_ping', {})).toBe(true);
    await expect(tool.execute('old', {}, undefined, undefined, current.execution)).rejects.toThrow();
    await expect(current.tools[0]!.execute('replay', saved, undefined, undefined, current.execution)).rejects.toThrow(
      'stale',
    );
    expect(await current.tool.execute('generic', generic, undefined, undefined, current.execution)).toMatchObject({
      isError: true,
    });
    generation++;
    await expect(
      current.tools[0]!.execute('unannounced', {}, undefined, undefined, current.execution),
    ).rejects.toThrow();
    expect(mock.callTool).not.toHaveBeenCalled();
    await current.dispose();
    expect(stopListening).toHaveBeenCalled();
  });

  it('asks before destructive mcp_use calls until the session toggle or an App grant skips it', async () => {
    const current = await setup();
    await current.start();
    await vi.waitFor(() => expect(mock.options).toHaveLength(1));
    mock.options[0]!.onServerStateChange?.({ serverName: 'example', state: 'connected' });
    await vi.waitFor(() => expect(current.tools).toHaveLength(1));
    expect(parseMcpSessionApprovalStatus(current.statuses[MCP_SESSION_APPROVAL_STATUS_KEY])).toEqual({
      host: false,
      session: false,
    });
    const policy = current.tool.approval!;
    expect(policy.requirement).toBe('ask');
    const input = { server: 'example', tool: 'ping', arguments: { a: 1 } };
    expect(await policy.applies!(input)).toBe(true);
    expect(await policy.applies!({ server: 'example', tool: 'missing' })).toBe(false);
    expect(policy.describe!(input)).toMatchObject({ title: 'example: ping' });
    const service = current.service();
    const release = service.approval!.grant('example_ping', { a: 1 });
    expect(await policy.applies!(input)).toBe(false);
    expect(await policy.applies!(input)).toBe(true);
    release();
    await current.command.execute('approve on', current.execution);
    expect(await policy.applies!(input)).toBe(false);
    expect(parseMcpSessionApprovalStatus(current.statuses[MCP_SESSION_APPROVAL_STATUS_KEY])).toEqual({
      host: false,
      session: true,
    });
    expect(current.execution.client.notify).toHaveBeenLastCalledWith(
      expect.objectContaining({ body: expect.stringContaining('without asking') }),
    );
    await current.command.execute('approve off', current.execution);
    expect(await policy.applies!(input)).toBe(true);
    await current.command.execute('approve maybe', current.execution);
    expect(current.execution.client.notify).toHaveBeenLastCalledWith(
      expect.objectContaining({ body: 'Use /mcp approve on, off or status.', level: 'warning' }),
    );
  });

  it('restores disconnected servers and the session approval toggle when the session restarts', async () => {
    const first = await connected();
    await first.command.execute('approve on', first.execution);
    await first.command.execute('disconnect example', first.execution);
    await first.stop();
    expect(first.entries.at(-1)?.data).toEqual({ disconnected: ['example'], autoApprove: true });

    // A fresh runtime over the same transcript stands in for a restarted session.
    mock.options.length = 0;
    mock.preview.mockReset();
    const restarted = await setup();
    restarted.entries.push(...first.entries);
    await restarted.start();
    await vi.waitFor(() => expect(mock.options).toHaveLength(1));
    mock.options[0]!.onServerStateChange?.({ serverName: 'example', state: 'connected' });
    await vi.waitFor(() =>
      expect(parseMcpSessionApprovalStatus(restarted.statuses[MCP_SESSION_APPROVAL_STATUS_KEY])).toEqual({
        host: false,
        session: true,
      }),
    );
    expect(
      parseMcpSessionAuthStatus(restarted.statuses[MCP_SESSION_AUTH_STATUS_KEY])?.find(
        (server) => server.name === 'example',
      ),
    ).toMatchObject({ state: 'closed' });
    expect(restarted.service().snapshot()).toHaveLength(0);

    // Reconnecting clears the saved disconnect.
    await restarted.command.execute('auth example', restarted.execution);
    await vi.waitFor(() => expect(restarted.entries.at(-1)?.data).toEqual({ disconnected: [], autoApprove: true }));
  });
  it('publishes every configured server before tool discovery', async () => {
    const current = await setup();
    await current.start();
    expect(parseMcpSessionAuthStatus(current.statuses[MCP_SESSION_AUTH_STATUS_KEY])).toEqual([
      {
        name: 'example',
        state: 'not-connected',
        management: {
          owner: 'repository',
          canEdit: false,
          canRemove: false,
          revision: expect.stringMatching(/^[a-f0-9]{64}$/u),
        },
      },
      {
        name: 'pending',
        state: 'not-connected',
        management: {
          owner: 'repository',
          canEdit: false,
          canRemove: false,
          revision: expect.stringMatching(/^[a-f0-9]{64}$/u),
        },
      },
    ]);
  });

  it('publishes warning origins without disabling tools, then clears them on session shutdown', async () => {
    const current = await connected();
    const warn = mock.options[0]!.onOutputSchemaWarning!;
    const warning = {
      serverName: 'example',
      toolName: 'ping',
      method: 'tools/list' as const,
      path: 'outputSchema.type',
      message: 'Expected an object output schema.',
    };
    warn(warning);
    const warnings = parseContextToolWarnings(current.statuses[CONTEXT_TOOL_WARNINGS_STATUS_KEY]);
    expect(warnings.mcp_use).toEqual([
      { source: 'example/ping (tools/list)', path: warning.path, message: warning.message },
    ]);
    expect(warnings.example_ping).toEqual(warnings.mcp_use);
    expect(current.service().snapshot()).toHaveLength(1);
    expect(current.execution.client.notify).not.toHaveBeenCalled();
    await current.stop();
    warn(warning);
    expect(current.statuses[CONTEXT_TOOL_WARNINGS_STATUS_KEY]).toBeUndefined();
  });

  it('registers named native declarations and lends the same guarded catalog without new connections', async () => {
    const current = await connected();
    expect(current.tools.map((tool) => tool.name)).toEqual(['example_ping']);
    const direct = current.tools[0]!;
    expect(direct).toMatchObject({ description: 'Ping upstream', parameters: { type: 'object' } });
    const child = current.childTool() as import('@agimon-ai/po-core/childSession').PoChildSessionMcpTool;
    expect(child.catalog?.snapshot()[0]).toBe(direct);
    expect(child.catalog?.resolveSelectors(['example/ping'])).toEqual(['example_ping']);
    expect(child.catalog?.resolveSelectors(['pending/ping'])).toEqual([]);
    await direct.execute('native', {}, undefined, undefined, current.execution);
    await child.catalog!.snapshot()[0]!.execute('borrowed', {});
    expect(mock.options).toHaveLength(1);
    const changed = vi.fn();
    const stop = child.catalog!.subscribe(changed);
    mock.options[0]!.onOutputSchemaWarning?.({
      serverName: 'example',
      toolName: 'ping',
      method: 'tools/call',
      path: 'value',
      message: 'warning',
    });
    expect(current.tools[0]).toBe(direct);
    await current.command.execute('disconnect example', current.execution);
    expect(current.tools).toEqual([]);
    expect(child.catalog!.snapshot()).toEqual([]);
    await expect(direct.execute('retired', {}, undefined, undefined, current.execution)).rejects.toThrow(
      'no longer available',
    );
    expect(changed).toHaveBeenCalled();
    stop();
  });

  it('retains equivalent Node declarations and replaces a changed same-name schema', async () => {
    const current = await connected();
    const original = current.tools[0]!;
    const rediscover = (inputSchema: object, outputSchema?: object) => {
      mock.ensureConnected.mockResolvedValueOnce({
        listTools: async () => [
          { name: 'ping', description: 'Ping upstream', inputSchema, outputSchema },
          { name: 'status', inputSchema: { type: 'object' } },
        ],
      });
      mock.options[0]!.onServerStateChange?.({ serverName: 'example', state: 'connected' });
    };
    // The added sibling proves discovery finished before checking the unchanged declaration.
    rediscover({ type: 'object' });
    await vi.waitFor(() => expect(current.tools).toHaveLength(2));
    const find = (name: string) => current.tools.find((tool) => tool.name === name);
    expect(find('example_ping')).toBe(original);
    const status = find('example_status');
    const schema = { type: 'object', properties: { target: { type: 'string' } }, required: ['target'] };
    rediscover({ type: 'object' }, schema);
    await vi.waitFor(() => expect(find('example_ping')).toMatchObject({ outputSchema: schema }));
    expect(current.tools).toHaveLength(2);
    expect(find('example_status')).toBe(status);
    await expect(original.execute('stale', {}, undefined, undefined, current.execution)).rejects.toThrow(
      'no longer available',
    );

    // Pi pins the input contract for the session. A changed input must not use the old declaration.
    rediscover(schema);
    await vi.waitFor(() => expect(current.tools).toEqual([status]));
    await current.dispose();
    mock.ensureConnected.mockResolvedValue({
      listTools: async () => [{ name: 'ping', description: 'Ping upstream', inputSchema: schema }],
    });
    const fresh = await setup();
    await fresh.start();
    await vi.waitFor(() => expect(mock.options).toHaveLength(2));
    await mock.options[1]!.beforeDispatch?.('example', { url: 'https://example.test/mcp' });
    mock.options[1]!.onServerStateChange?.({ serverName: 'example', state: 'connected' });
    await vi.waitFor(() => expect(fresh.tools[0]?.parameters).toMatchObject(schema));
  });

  it('retires same-name native and remote declarations before reload replaces their runtime', async () => {
    const current = await connected();
    const native = current.tools[0]!;
    const lifecycle = new AbortController();
    const remote = sessionMcp({
      services: { get: <T>(name: string) => current.context.lookup(name) as T | undefined },
      signal: lifecycle.signal,
      refresh: vi.fn(),
    } as unknown as Parameters<typeof sessionMcp>[0])[0]!;
    await current.command.execute('reload', current.execution);
    await vi.waitFor(() => expect(mock.options).toHaveLength(2));
    mock.options[1]!.onServerStateChange?.({ serverName: 'example', state: 'connected' });
    await vi.waitFor(() => expect(current.tools).toHaveLength(1));
    expect(current.tools[0]!.name).toBe(native.name);
    expect(current.tools[0]).not.toBe(native);
    mock.callTool.mockClear();
    await expect(native.execute('retired-native', {}, undefined, undefined, current.execution)).rejects.toThrow(
      'no longer available',
    );
    await expect(remote.execute('retired-remote', {}, undefined, undefined, current.execution)).rejects.toThrow(
      'no longer available',
    );
    expect(mock.callTool).not.toHaveBeenCalled();
    await current.tools[0]!.execute('replacement', {}, undefined, undefined, current.execution);
    expect(mock.callTool).toHaveBeenCalledOnce();
    lifecycle.abort();
  });

  it('publishes the filtered parent MCP dispatcher for child sessions', async () => {
    const current = await connected();
    const childTool = current.childTool();
    expect(childTool?.name).toBe('mcp');
    await expect(childTool!.execute('child-call', { server: 'example', tool: 'ping' })).resolves.toMatchObject({
      content: [{ text: 'ok' }],
    });
    expect(mock.callTool).toHaveBeenLastCalledWith(
      'ping',
      {},
      { timeout: 500, signal: expect.any(AbortSignal), onResult: expect.any(Function) },
    );

    await current.command.execute('disconnect example', current.execution);
    await expect(
      childTool!.execute('child-after-disconnect', { server: 'example', tool: 'ping', arguments: {} }),
    ).rejects.toThrow('not available in this session');
  });

  it('publishes all server states, the shared status service, and upstream tools without the Pi adapter', async () => {
    const current = await connected();
    mock.options[0]!.onServerStateChange?.({ serverName: 'pending', state: 'failed', error: 'fixture failure' });
    await vi.waitFor(() =>
      expect(parseMcpSessionAuthStatus(current.statuses[MCP_SESSION_AUTH_STATUS_KEY])).toEqual([
        {
          name: 'example',
          management: {
            owner: 'repository',
            canEdit: false,
            canRemove: false,
            revision: expect.stringMatching(/^[a-f0-9]{64}$/u),
          },
          state: 'connected',
          tools: [expect.objectContaining({ name: 'ping' })],
        },
        {
          name: 'pending',
          management: {
            owner: 'repository',
            canEdit: false,
            canRemove: false,
            revision: expect.stringMatching(/^[a-f0-9]{64}$/u),
          },
          state: 'failed',
        },
      ]),
    );
    const status = current.context.resolve(PO_MCP_STATUS_CONTRACT)!;
    expect(status.getSnapshot().servers.find((server) => server.name === 'example')?.tools).toHaveLength(1);
    const lifecycle = new AbortController();
    const refresh = vi.fn();
    const tools = sessionMcp({
      services: { get: <T>(name: string) => current.context.lookup(name) as T | undefined },
      signal: lifecycle.signal,
      refresh,
    } as unknown as Parameters<typeof sessionMcp>[0]);
    expect(tools).toHaveLength(1);
    expect(tools[0]?.name).toBe(current.service().snapshot()[0]?.piName);
    await tools[0]!.execute('call', {}, undefined, undefined, current.execution);
    expect(mock.callTool).toHaveBeenCalledWith(
      'ping',
      {},
      {
        timeout: 500,
        onResult: expect.any(Function),
        signal: expect.any(AbortSignal),
      },
    );
    await current.command.execute('disconnect example', current.execution);
    expect(refresh).toHaveBeenCalled();
    expect(current.service().snapshot()).toEqual([]);
    lifecycle.abort();
  });

  it('completes the reload transition while OAuth is still pending', async () => {
    const current = await connected();
    let finish!: () => void,
      started = false,
      settled = false;
    mock.ensureConnected.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          started = true;
          finish = () => {
            settled = true;
            resolve();
          };
        }),
    );
    try {
      await current.command.execute('auth example', current.execution);
      await vi.waitFor(() => expect(started).toBe(true));
      fs.writeFileSync(
        path.join(root, '.mcp.json'),
        JSON.stringify({ mcpServers: { replacement: { command: 'unused-fixture' } } }),
      );
      await current.command.execute('reload', current.execution);
      expect(parseMcpSessionAuthStatus(current.statuses[MCP_SESSION_AUTH_STATUS_KEY])?.[0]?.name).toBe('replacement');
      expect(settled).toBe(false);
    } finally {
      finish?.();
    }
  }, 5000);

  it('keeps provider failures out of authorization notices, localization variables and status', async () => {
    const current = await connected();
    const failure = 'https://provider.invalid/?token=synthetic-secret';
    mock.ensureConnected.mockRejectedValueOnce(new Error(failure));
    await current.command.execute('auth example', current.execution);
    const error = 'Try signing in again from the MCP servers panel.';
    await vi.waitFor(() =>
      expect(current.execution.client.notify).toHaveBeenCalledWith(
        expect.objectContaining({
          level: 'warning',
          body: 'Could not authorize example: ' + error,
          localization: {
            body: {
              key: 'mcp.notice.authorizeFailed',
              fallback: 'Could not authorize {server}: {error}',
              vars: { server: 'example', error },
            },
          },
        }),
      ),
    );
    mock.options[0]!.onServerStateChange?.({ serverName: 'example', state: 'failed', error: failure });
    await current.command.execute('status', current.execution);
    expect(current.execution.client.notify).toHaveBeenLastCalledWith(
      expect.objectContaining({ body: expect.stringContaining('example: failed') }),
    );
    expect(JSON.stringify(vi.mocked(current.execution.client.notify).mock.calls)).not.toContain('synthetic-secret');
  });

  it('logs only the operation when authorization fails after disconnect', async () => {
    const warnings: Array<{ level: string; message: unknown }> = [];
    const logger = Logger.make(({ logLevel, message }) => {
      warnings.push({ level: logLevel, message });
    });
    const current = await connected(logger);
    let rejectSignIn!: (error: Error) => void;
    mock.ensureConnected.mockImplementationOnce(
      () =>
        new Promise<void>((_, reject) => {
          rejectSignIn = reject;
        }),
    );
    await current.command.execute('auth example', current.execution);
    await vi.waitFor(() => expect(rejectSignIn).toBeDefined());
    await current.command.execute('disconnect example', current.execution);
    rejectSignIn(new Error('token=synthetic-secret'));
    await vi.waitFor(() =>
      expect(warnings).toContainEqual({
        level: 'Warn',
        message: ['MCP OAuth authorization failed for example after request became stale'],
      }),
    );
    expect(JSON.stringify(warnings)).not.toContain('synthetic-secret');
    expect(JSON.stringify(vi.mocked(current.execution.client.notify).mock.calls)).not.toContain('synthetic-secret');
  });

  it('runs genuine authorization without requesting a pasted code or blocking the command', async () => {
    const current = await connected();
    let finish!: () => void;
    mock.ensureConnected.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    await current.command.execute('auth example', current.execution);
    await vi.waitFor(() =>
      expect(mock.ensureConnected).toHaveBeenCalledWith('example', { tokenStore: expect.anything() }),
    );
    expect(mock.clearToken).not.toHaveBeenCalled();
    expect(current.execution.client.request).not.toHaveBeenCalled();
    mock.options[0]!.onAuthorizationUrl?.(new URL('https://auth.example.test/authorize'), 'example');
    expect(parseMcpSessionAuthStatus(current.statuses[MCP_SESSION_AUTH_STATUS_KEY])?.[0]?.authorizationUrl).toBe(
      'https://auth.example.test/authorize',
    );
    expect(current.execution.client.notify).not.toHaveBeenCalledWith(
      expect.objectContaining({ body: 'example is authorized.' }),
    );
    finish();
    await vi.waitFor(() =>
      expect(current.execution.client.notify).toHaveBeenCalledWith(
        expect.objectContaining({ body: 'example is authorized.' }),
      ),
    );
  });

  it('disconnects without clearing credentials and prevents generic dispatch from reconnecting it', async () => {
    const current = await connected();
    await current.command.execute('disconnect example', current.execution);
    expect(mock.disconnect).toHaveBeenCalledWith('example');
    expect(mock.clearToken).not.toHaveBeenCalled();
    expect(parseMcpSessionAuthStatus(current.statuses[MCP_SESSION_AUTH_STATUS_KEY])?.[0]?.state).toBe('closed');
    mock.ensureConnected.mockClear();
    expect(
      await current.tool.execute('call', { server: 'example', tool: 'ping' }, undefined, undefined, current.execution),
    ).toMatchObject({ isError: true });
    expect(mock.ensureConnected).not.toHaveBeenCalled();
  });

  it('refuses unreviewed scoped removal without disconnecting or clearing the grant', async () => {
    const current = await connected();
    await current.command.execute('unauthorize example', current.execution);
    expect(mock.disconnect).not.toHaveBeenCalled();
    expect(mock.clearToken).not.toHaveBeenCalled();
    expect(current.execution.client.notify).toHaveBeenLastCalledWith(
      expect.objectContaining({ body: expect.stringContaining('Review'), level: 'warning' }),
    );
  });

  it('redacts non-Error disconnect failures', async () => {
    const current = await connected();
    mock.disconnect.mockRejectedValueOnce('disconnect failed');
    await current.command.execute('disconnect example', current.execution);
    expect(current.execution.client.notify).toHaveBeenLastCalledWith(
      expect.objectContaining({ body: 'Check your MCP settings and try again.', level: 'warning' }),
    );
  });

  it('redacts non-Error MCP invocation failures', async () => {
    const current = await connected();
    mock.ensureConnected.mockRejectedValueOnce('connection failed');
    await expect(
      current.tool.execute('call', { server: 'example', tool: 'ping' }, undefined, undefined, current.execution),
    ).resolves.toMatchObject({ isError: true, content: [{ text: 'Check your MCP settings and try again.' }] });
  });

  it('reloads changed source contents even when their configured paths are unchanged', async () => {
    const current = await connected();
    fs.writeFileSync(
      path.join(root, '.mcp.json'),
      JSON.stringify({ mcpServers: { replacement: { command: 'unused-fixture' } } }),
    );
    await current.command.execute('reload', current.execution);
    expect(parseMcpSessionAuthStatus(current.statuses[MCP_SESSION_AUTH_STATUS_KEY])).toEqual([
      {
        name: 'replacement',
        management: {
          owner: 'repository',
          canEdit: false,
          canRemove: false,
          revision: expect.stringMatching(/^[a-f0-9]{64}$/u),
        },
        state: 'not-connected',
      },
    ]);
    expect(current.service().snapshot()).toEqual([]);
  });

  it('discovers repository MCP from exact session cwd while retaining selected projection policy', async () => {
    const configPath = path.join(root, '.mcp.json');
    const contents = fs.readFileSync(configPath);
    const projection: PoMcpProjection = {
      version: 1,
      enabled: true,
      fingerprint: 'selected',
      repoRoot: root,
      stagingDirectory: path.join(root, 'projection-stage'),
      sources: [
        {
          sourceId: 'repository:selected',
          owner: 'repository',
          format: 'native',
          configPath,
          contentDigest: createHash('sha256').update(contents).digest('hex'),
        },
      ],
    };
    const sessionCwd = path.join(root, 'nested');
    fs.mkdirSync(sessionCwd);
    const sessionConfigPath = path.join(sessionCwd, '.mcp.json');
    fs.writeFileSync(sessionConfigPath, JSON.stringify({ mcpServers: { selected: { command: 'selected-server' } } }));
    const current = await setup(true, projection, true, sessionCwd);
    expect(current.execution.cwd).toBe(sessionCwd);
    expect(current.execution.repoRoot).toBe(root);
    await current.start();
    expect(parseMcpSessionAuthStatus(current.statuses[MCP_SESSION_AUTH_STATUS_KEY])).toEqual([
      {
        name: 'selected',
        management: {
          owner: 'repository',
          canEdit: false,
          canRemove: false,
          revision: expect.stringMatching(/^[a-f0-9]{64}$/u),
        },
        state: 'not-connected',
      },
    ]);
    await vi.waitFor(() => expect(mock.options).toHaveLength(1));
    expect(mock.options[0]?.configSources).toEqual([
      expect.objectContaining({ path: sessionConfigPath, format: 'claude' }),
    ]);
    expect(mock.options[0]?.workspaceRoot).toBe(root);
    expect(mock.options[0]?.executionCwd).toBe(sessionCwd);
    expect(mock.options[0]?.environment).toMatchObject(current.execution.environment);
    await current.command.execute('reload', current.execution);
    expect(parseMcpSessionAuthStatus(current.statuses[MCP_SESSION_AUTH_STATUS_KEY])).toEqual([
      {
        name: 'selected',
        management: {
          owner: 'repository',
          canEdit: false,
          canRemove: false,
          revision: expect.stringMatching(/^[a-f0-9]{64}$/u),
        },
        state: 'not-connected',
      },
    ]);
  });

  it('loads a domain-selected plugin MCP source without broadening to repository servers', async () => {
    const configPath = path.join(root, 'plugin.mcp.json');
    const content = JSON.stringify({ mcpServers: { pluginOnly: { command: 'plugin-server' } } });
    fs.writeFileSync(configPath, content);
    const sessionCwd = path.join(root, 'plugin-session');
    fs.mkdirSync(sessionCwd);
    const current = await setup(
      true,
      {
        version: 1,
        enabled: true,
        fingerprint: 'selected-plugin',
        repoRoot: root,
        stagingDirectory: path.join(root, 'projection-stage'),
        sources: [
          {
            sourceId: 'plugin:selected',
            owner: 'plugin',
            format: 'native',
            configPath,
            contentDigest: createHash('sha256').update(content).digest('hex'),
          },
        ],
      },
      true,
      sessionCwd,
    );
    await current.start();
    expect(parseMcpSessionAuthStatus(current.statuses[MCP_SESSION_AUTH_STATUS_KEY])).toEqual([
      {
        name: 'pluginOnly',
        management: { owner: 'read-only', canEdit: false, canRemove: false },
        state: 'not-connected',
      },
    ]);
    await vi.waitFor(() =>
      expect(mock.options[0]?.configSources).toEqual([expect.objectContaining({ path: configPath })]),
    );
  });
  it.each(['revived', 'switched', 'late'] as const)('resolves MCP for a %s domain selection', async (scenario) => {
    const configPath = path.join(root, 'plugin.mcp.json');
    const content = JSON.stringify({ mcpServers: { pluginOnly: { command: 'plugin-server' } } });
    fs.writeFileSync(configPath, content);
    const initial: PoMcpProjection = {
      version: 1,
      enabled: true,
      fingerprint: 'initial',
      repoRoot: root,
      stagingDirectory: path.join(root, 'projection-stage'),
      sources: [],
    };
    const resolve = vi.fn(async (domains: readonly string[]) => ({
      projection: {
        ...initial,
        fingerprint: JSON.stringify(domains),
        sources: domains.includes('staging')
          ? [
              {
                sourceId: 'plugin:selected',
                owner: 'plugin' as const,
                format: 'native' as const,
                configPath,
                contentDigest: createHash('sha256').update(content).digest('hex'),
              },
            ]
          : [],
      },
      cleanup: async () => {},
    }));
    const current = await setup(true, initial, true, root, scenario === 'late' ? undefined : { resolve });
    if (scenario !== 'switched') Object.assign(current.execution.selection, { domains: ['initial', 'staging'] });
    await current.start();
    if (scenario === 'late') {
      await current.bindResolver({ resolve });
      await vi.waitFor(() => expect(current.statuses[MCP_SESSION_AUTH_STATUS_KEY]).toContain('pluginOnly'));
    }
    if (scenario === 'switched') {
      await current.select(['initial', 'staging']);
      await current.select(['initial', 'staging'], 'other');
    }
    expect(resolve).toHaveBeenLastCalledWith(['initial', 'staging']);
    expect(parseMcpSessionAuthStatus(current.statuses[MCP_SESSION_AUTH_STATUS_KEY])).toEqual([
      {
        name: 'pluginOnly',
        management: { owner: 'read-only', canEdit: false, canRemove: false },
        state: 'not-connected',
      },
    ]);
  });

  it('publishes domain plugin servers before discovery and withdraws them when deselected', async () => {
    const pluginConfig = path.join(root, 'staging.mcp.json');
    const contents = JSON.stringify({
      mcpServers: {
        'agiflow-mcp': { type: 'http', url: 'https://mcp-a.example.test/api/v1/mcp/0.0.3' },
        'boomlink-mcp': { type: 'http', url: 'https://mcp-b.example.test/api/v1/mcp/0.0.1' },
      },
    });
    fs.writeFileSync(pluginConfig, contents);
    const baseline = path.join(root, '.mcp.json');
    const source = (configPath: string, owner: 'plugin' | 'repository') => ({
      sourceId: `${owner}:${configPath}`,
      owner,
      format: 'native' as const,
      configPath,
      contentDigest: createHash('sha256').update(fs.readFileSync(configPath)).digest('hex'),
    });
    const initial: PoMcpProjection = {
      version: 1,
      enabled: true,
      fingerprint: 'initial',
      repoRoot: root,
      stagingDirectory: path.join(root, 'projection-stage'),
      sources: [source(baseline, 'repository')],
    };
    const cleanup = vi.fn(async () => {});
    const resolve = vi.fn(async (domains: readonly string[]) => ({
      projection: {
        ...initial,
        fingerprint: JSON.stringify(domains),
        sources: [
          source(baseline, 'repository'),
          ...(domains.includes('staging') ? [source(pluginConfig, 'plugin')] : []),
        ],
      },
      cleanup,
    }));
    const current = await setup(true, initial, true, root, { resolve });
    await current.start();
    await current.select(['initial', 'staging']);
    expect(parseMcpSessionAuthStatus(current.statuses[MCP_SESSION_AUTH_STATUS_KEY])).toEqual([
      {
        name: 'example',
        management: {
          owner: 'repository',
          canEdit: false,
          canRemove: false,
          revision: expect.stringMatching(/^[a-f0-9]{64}$/u),
        },
        state: 'not-connected',
      },
      {
        name: 'pending',
        management: {
          owner: 'repository',
          canEdit: false,
          canRemove: false,
          revision: expect.stringMatching(/^[a-f0-9]{64}$/u),
        },
        state: 'not-connected',
      },
      {
        name: 'agiflow-mcp',
        oauthEligible: true,
        callbackMode: 'loopback',
        management: { owner: 'read-only', canEdit: false, canRemove: false },
        state: 'not-connected',
      },
      {
        name: 'boomlink-mcp',
        oauthEligible: true,
        callbackMode: 'loopback',
        management: { owner: 'read-only', canEdit: false, canRemove: false },
        state: 'not-connected',
      },
    ]);
    await current.command.execute('reload', current.execution);
    expect(resolve).toHaveBeenLastCalledWith(['initial', 'staging']);
    await current.select(['initial']);
    expect(
      parseMcpSessionAuthStatus(current.statuses[MCP_SESSION_AUTH_STATUS_KEY])?.map((server) => server.name),
    ).toEqual(['example', 'pending']);
    expect(cleanup).toHaveBeenCalled();
    await current.select(['initial', 'staging']);
    expect(
      parseMcpSessionAuthStatus(current.statuses[MCP_SESSION_AUTH_STATUS_KEY])?.map((server) => server.name),
    ).toContain('agiflow-mcp');
  });

  it('withdraws managed tools and codemode declarations when selection domains change and refuses stale reload', async () => {
    const configPath = path.join(root, '.mcp.json');
    const contents = fs.readFileSync(configPath);
    const current = await setup(
      true,
      {
        version: 1,
        enabled: true,
        fingerprint: 'initial',
        repoRoot: root,
        stagingDirectory: path.join(root, 'projection-stage'),
        sources: [
          {
            sourceId: 'repository:mcp',
            owner: 'repository',
            format: 'native',
            configPath,
            contentDigest: createHash('sha256').update(contents).digest('hex'),
          },
        ],
      },
      true,
      root,
      undefined,
      true,
    );
    const namespace = current.registerNamespace.mock.calls[0]![1];
    await current.start();
    await vi.waitFor(() => expect(mock.options).toHaveLength(1));
    mock.options[0]!.onServerStateChange?.({ serverName: 'example', state: 'connected' });
    await vi.waitFor(() => expect(current.service().snapshot()).toHaveLength(1));
    expect(namespace.declarations).toContain('readonly example:');
    const bound = namespace.bind({
      sessionId: current.execution.sessionId,
      signal: new AbortController().signal,
      onDispose: vi.fn(),
    });
    await current.select(['changed']);
    expect(namespace.declarations).not.toContain('readonly example:');
    const call = bound.call as (server: string, tool: string) => Promise<unknown>;
    mock.callTool.mockClear();
    await expect(call('example', 'ping')).rejects.toThrow('new exec');
    expect(mock.callTool).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(current.service().snapshot()).toEqual([]));
    expect(
      await current.tool.execute('call', { server: 'example', tool: 'ping' }, undefined, undefined, current.execution),
    ).toMatchObject({ isError: true, content: [{ text: expect.stringContaining('stale') }] });
    await expect(current.childTool()!.execute('call', { server: 'example', tool: 'ping' })).rejects.toThrow('stale');
    await current.command.execute('reload', current.execution);
    expect(current.service().snapshot()).toEqual([]);
    expect(mock.options).toHaveLength(1);
    expect(current.execution.client.notify).toHaveBeenLastCalledWith(
      expect.objectContaining({ body: expect.stringContaining('stale'), level: 'warning' }),
    );
  });

  it('fails closed when a managed projection is missing despite ambient repository and environment', async () => {
    const current = await setup(true, undefined, true);
    await current.start();
    expect(current.service().snapshot()).toEqual([]);
    expect(current.statuses[MCP_SESSION_AUTH_STATUS_KEY]).toBeUndefined();
    expect(mock.start).not.toHaveBeenCalled();
    await current.command.execute('reload', current.execution);
    expect(current.service().snapshot()).toEqual([]);
    expect(mock.start).not.toHaveBeenCalled();
  });

  it('honors an explicitly empty managed projection instead of the ambient repository', async () => {
    const current = await setup(
      true,
      {
        version: 1,
        enabled: true,
        fingerprint: 'empty',
        repoRoot: root,
        stagingDirectory: path.join(root, 'projection-stage'),
        sources: [],
      },
      true,
    );
    await current.start();
    expect(current.service().snapshot()).toEqual([]);
    expect(mock.start).not.toHaveBeenCalled();
  });

  it('keeps explicitly disabled sessions empty and never creates a runtime', async () => {
    const current = await setup(false);
    await current.start();
    expect(current.statuses[MCP_SESSION_AUTH_STATUS_KEY]).toBeUndefined();
    expect(current.service().snapshot()).toEqual([]);
    expect(current.tools).toEqual([]);
    expect(mock.start).not.toHaveBeenCalled();
    await current.command.execute('auth example', current.execution);
    expect(mock.disconnect).not.toHaveBeenCalled();
  });

  it('keeps the environment available when code mode sees status changes without new tools', async () => {
    const readiness = { ready: true };
    const selection = {
      current: async () => {
        if (!readiness.ready) throw new Error('Selection is being applied');
        return { profile: { id: 'dev' }, generation: 1 };
      },
      subscribe: () => () => undefined,
    } as unknown as SessionEnvironment;
    const current = await setup(true, undefined, false, root, undefined, true, selection, readiness);
    readiness.ready = true;
    await current.start();
    expect(readiness.ready).toBe(true);
    await vi.waitFor(() => expect(mock.start).toHaveBeenCalledOnce());
    await current.command.execute('auth example', current.execution);
    await vi.waitFor(() =>
      expect(mock.ensureConnected).toHaveBeenCalledWith('example', { tokenStore: expect.anything() }),
    );
    expect(mock.clearToken).not.toHaveBeenCalled();
  });
  it('resumes detached startup when selection blocks the environment after state restoration', async () => {
    const readiness = { ready: true, onNotice: vi.fn() };
    const blocked = vi.fn();
    let reads = 0;
    const selection = {
      current: async () => {
        if (++reads === 2) readiness.ready = false;
        if (!readiness.ready) {
          blocked();
          throw new Error('Headless dispatch is blocked until selection is coherently applied');
        }
        return { profile: { id: 'dev' }, generation: 1 };
      },
      subscribe: () => () => undefined,
    } as unknown as SessionEnvironment;
    const current = await setup(true, undefined, false, root, undefined, false, selection, readiness);
    await current.start();
    await vi.waitFor(() => expect(blocked).toHaveBeenCalledOnce());
    expect(mock.start).not.toHaveBeenCalled();
    await current.becomeReady();
    await vi.waitFor(() => expect(mock.start).toHaveBeenCalledOnce());
    expect(readiness.onNotice).not.toHaveBeenCalledWith(expect.stringContaining('STARTUP_FAILED'));
  });

  it('waits for host readiness if state restoration loses environment access', async () => {
    const readiness = { ready: true, onNotice: vi.fn() };
    const selection = {
      current: vi
        .fn()
        .mockImplementationOnce(async () => {
          readiness.ready = false;
          throw new Error('selection blocked');
        })
        .mockResolvedValue({ profile: { id: 'dev' }, generation: 1 }),
      subscribe: () => () => undefined,
    } as unknown as SessionEnvironment;
    const current = await setup(true, undefined, false, root, undefined, false, selection, readiness);
    current.entries.push({
      type: 'custom',
      customType: 'mcp.session.state',
      data: { disconnected: ['example'], autoApprove: true, selectionKey: 'other' },
    });
    await current.start();
    expect(readiness.onNotice).not.toHaveBeenCalled();
    expect(mock.start).not.toHaveBeenCalled();
    await current.becomeReady();
    await vi.waitFor(() => expect(mock.start).toHaveBeenCalledOnce());
    mock.options[0]!.onServerStateChange?.({ serverName: 'example', state: 'connected' });
    expect(
      parseMcpSessionAuthStatus(current.statuses[MCP_SESSION_AUTH_STATUS_KEY])?.find(
        (server) => server.name === 'example',
      ),
    ).toMatchObject({ state: 'closed' });
    expect(parseMcpSessionApprovalStatus(current.statuses[MCP_SESSION_APPROVAL_STATUS_KEY])?.session).toBe(false);
  });

  it('reports one classified notice per detached failure without exposing error text', async () => {
    const readiness = { ready: true, onNotice: vi.fn() };
    mock.start.mockRejectedValueOnce(Object.assign(new Error('private detail'), { code: 'EACCES' }));
    const current = await setup(true, undefined, false, root, undefined, false, undefined, readiness);
    await current.start();
    await vi.waitFor(() => expect(readiness.onNotice).toHaveBeenCalled());
    expect(readiness.onNotice.mock.calls).toEqual([
      ['MCP startup failed (STARTUP_FAILED:1): EACCES. Check /mcp status.'],
    ]);
  });

  it('keeps startup errors out of chat and clears stale callbacks on stop', async () => {
    mock.start.mockRejectedValueOnce(new Error('startup failed'));
    const current = await setup();
    const stop = await current.start();
    await vi.waitFor(() => expect(mock.start).toHaveBeenCalledOnce());
    await stop();
    expect(current.execution.client.notify).not.toHaveBeenCalled();
    mock.options[0]!.onAuthorizationUrl?.(new URL('https://auth.example.test/late'), 'example');
    expect(current.statuses).toEqual({});
    expect(current.service().snapshot()).toEqual([]);
  });

  it('withdraws status and tools even when runtime disposal fails', async () => {
    const current = await connected();
    mock.dispose.mockRejectedValueOnce(new Error('disconnect failed'));
    await expect(current.stop()).rejects.toThrow('disconnect failed');
    expect(current.statuses).toEqual({});
    expect(current.service().snapshot()).toEqual([]);
  });

  it('fails closed when reload cannot dispose the old runtime', async () => {
    const current = await connected();
    mock.dispose.mockRejectedValueOnce(new Error('disconnect failed'));
    await current.command.execute('reload', current.execution);
    expect(current.statuses[MCP_SESSION_AUTH_STATUS_KEY]).toBeUndefined();
    expect(current.service().snapshot()).toEqual([]);
    expect(mock.start).toHaveBeenCalledTimes(1);
    expect(current.execution.client.notify).toHaveBeenLastCalledWith(
      expect.objectContaining({
        body: 'Check your MCP settings and try again.',
        level: 'warning',
      }),
    );
  });

  it('isolates session state and validates management commands before touching connections', async () => {
    const first = await connected();
    const second = await setup(false);
    await second.start();
    expect(first.service().snapshot()).toHaveLength(1);
    expect(second.service().snapshot()).toEqual([]);
    mock.disconnect.mockClear();
    for (const args of [
      'auth',
      'auth missing',
      'disconnect missing',
      'unauthorize',
      'unauthorize missing',
      'unexpected',
    ])
      await first.command.execute(args, first.execution);
    expect(mock.disconnect).not.toHaveBeenCalled();
    await first.command.execute('status', first.execution);
    expect(first.execution.client.notify).toHaveBeenLastCalledWith(
      expect.objectContaining({ body: expect.stringContaining('example: connected') }),
    );
  });
});
