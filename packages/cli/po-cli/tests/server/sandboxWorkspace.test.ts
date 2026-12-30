import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { globalPoConfigDirectory } from '@agimon-ai/po-config/config';
import { createHarnessSessionAsync, loadHarnessStateAsync } from '@agimon-ai/po-config/harnessStore';
import * as hubs from '@agimon-ai/po-core/headlessHub';
import type { PoHubSessionCreateRequest } from '@agimon-ai/po-core/hubChannel';
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-core/platform';
import { poProtocol } from '@agimon-ai/po-core/protocolTransport';
import * as serverPlugins from '@agimon-ai/po-core/serverPlugin';
import * as serverLogs from '@agimon-ai/po-core/serverTelemetry';
import * as sandboxModule from '@agimon-ai/po-core/workspaceSandboxes';
import type { PoWorkspaceSandboxProvider } from '@agimon-ai/po-core/workspaceSandboxes';
import { createPoDb, migrationRunner, PO_DB_FILE } from '@agimon-ai/po-db';
import { openNodeSqliteDatabase } from '@agimon-ai/po-host-node';
import * as moduleResolution from '@agimon-ai/po-host-node/moduleResolution';
import * as web from '@agimon-ai/po-host-node/webCompositions';
import { createRegistryStore } from '@agimon-ai/po-registry';
import registryMigrations from '@agimon-ai/po-registry/extensions/migrations.sqlite';
import registryModels from '@agimon-ai/po-registry/extensions/models.sqlite';
import * as remotes from '@agimon-ai/po-remote';
import * as sessionHistory from '@agimon-ai/po-session/history';
import { afterEach, describe, expect, it, type MockInstance, vi } from 'vitest';

import { cliHost } from '../../src/bin/hostBootstrap';
import * as assemblers from '../../src/builders/cli/extensionAssembler';
import * as contexts from '../../src/builders/cli/harnessContext';
import * as computers from '../../src/builders/server/computerUseBinding';
import { registerContainedSessionMethods } from '../../src/builders/server/containedSessions';
import * as servers from '../../src/builders/server/headlessServer';
import * as idleRestarts from '../../src/builders/server/idleRestart';
import * as serverCandidates from '../../src/builders/server/index';
import * as liveActivityPush from '../../src/builders/server/liveActivityPush';
import * as logSink from '../../src/builders/server/logSink';
import * as mcpCandidates from '../../src/builders/server/mcpBundle';
import * as mcp from '../../src/builders/server/mcpBundleLoader';
import { createOpenSessionRegistry } from '../../src/builders/server/openSessionRegistry';
import { runServerRuntime } from '../../src/builders/server/runtime';
import type { ServerRuntimeEnvironment } from '../../src/builders/server/types';
import * as webBuilds from '../../src/builders/web';
import * as harnessLogs from '../../src/composition/runtimeLogSinkTelemetry';
import type { HarnessOptions } from '../../src/composition/types/harness';
import { loadSandboxDatabase, sessionIds } from '../helpers/sandboxRegistry';

const REFUSAL = "This workspace's sandbox is not running, so its sessions are unavailable.";

afterEach(() => vi.restoreAllMocks());

// The fake container below is a real hub and listener, created around the doubles the host runtime gets.
const realCreateHub = hubs.createHeadlessHub;
const realServe = servers.serveHeadlessServer;

/** A sandbox stand-in: a real hub and token-gated listener with the contained session methods. */
async function fakeSandbox(workspaceId: string, root: string) {
  const sandboxHub = realCreateHub({
    platform: (await import('@agimon-ai/po-host-node')).createNodePlatform(),
    manager: { closeSession: async () => undefined } as never,
    readGitStatus: async () => undefined,
  });
  sandboxHub.registerWorkspace({ id: workspaceId, root });
  let next = 0;
  const requests: PoHubSessionCreateRequest[] = [];
  registerContainedSessionMethods(sandboxHub.pluginRegistry, {
    open: async (request) => {
      requests.push(request);
      const sessionId = `box-${String(++next)}`;
      let exit!: (code: number) => void;
      const exited = new Promise<number>((resolve) => {
        exit = resolve;
      });
      const runtime = {
        sessionId,
        laneName: 'main',
        exited,
        onPresentationFrame: () => () => undefined,
        readEntries: async () => ({ entries: [], leafId: null }),
        readState: async () => ({ sessionId, thinkingLevel: 'off', isStreaming: false }),
        readLifecycle: async () => ({ operation: null, paused: false, revision: 0, queue: [] }),
        listCommands: () => [],
        availableModels: async () => [],
        availableThinkingLevels: async () => [],
        getSessionStats: async () => ({}),
        session: { snapshot: async () => ({}) },
      };
      sandboxHub.register({
        id: sessionId,
        workspaceId,
        name: request.name,
        cwd: request.cwd,
        createdAt: new Date().toISOString(),
        host: {
          runtime,
          host: undefined,
          toolSurface: {},
          mcpSurface: {},
          preparePackages: () => undefined,
          activatePackages: async () => undefined,
          canDispatch: () => true,
          onPresentationFrame: () => () => undefined,
          respondToExtensionUi: () => false,
          dispose: async () => exit(0),
        } as never,
      });
      return { sessionId, cwd: request.cwd, workspaceId };
    },
    close: (sessionId) => sandboxHub.closeSession(sessionId),
  });
  const listener = await realServe({
    protocol: poProtocol,
    headlessHub: sandboxHub,
    port: 0,
    token: 'sandbox-token',
    publicRoutes: false,
  });
  return {
    hub: sandboxHub,
    requests,
    endpoint: async () => ({ origin: listener.url.replace('localhost', '127.0.0.1'), token: 'sandbox-token' }),
    async close() {
      await listener.close();
      await sandboxHub.close();
    },
  };
}

/** A repository folder: a directory with a `.git` directory. */
function repository(directory: string): string {
  fs.mkdirSync(path.join(directory, '.git'), { recursive: true });
  return directory;
}

/**
 * Runs the real server runtime and hub admission against a seeded workspace registry. Network, rendering and
 * session hosts are doubled; the registry file, the marker files and the admission code are real.
 */
async function startRuntime(input: {
  noSession: boolean;
  cwd: (root: string) => string;
  seedSessions?: (agentDir: string, root: string) => Promise<void>;
  seed: (root: string) => { id: string; root: string; name?: string; sandbox?: string; declaration?: string }[];
  providers?: readonly string[];
  /** Each registered provider's clean-stop hook. */
  onCleanStop?: () => Promise<void>;
  /** Each registered provider's sandbox endpoint. */
  endpoint?: PoWorkspaceSandboxProvider['endpoint'];
  /** A one-shot automation run instead of the long-lived hub. */
  automation?: ServerRuntimeEnvironment['automation'];
  /** Each registered provider's lifecycle and sandbox Po home, for the session handover. */
  handoff?: Required<Pick<PoWorkspaceSandboxProvider, 'start' | 'stop' | 'sessionHome'>>;
  /** Each registered provider's availability and status reports. */
  reports?: Pick<PoWorkspaceSandboxProvider, 'availability' | 'status' | 'onStatusChange'>;
  /** The launch arguments, and what the harness parser settles from them. */
  launchArgs?: string[];
  harness?: { preset?: string; domains?: string[]; launch?: HarnessOptions['launch'] };
}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sandbox-workspace-')));
  const homeDirectory = path.join(root, 'home');
  const controller = new AbortController();
  fs.mkdirSync(homeDirectory);
  const globalRoot = globalPoConfigDirectory(homeDirectory, undefined, cliHost.path);
  fs.mkdirSync(globalRoot, { recursive: true });
  const modes = 'defaultPreset: minimal\nlayers: {}\npreset:\n  minimal: []\n';
  fs.writeFileSync(path.join(globalRoot, 'presets.yaml'), modes);
  const tokenFile = path.join(root, 'token');
  fs.writeFileSync(tokenFile, 'test-token');
  const piDirectory = path.join(homeDirectory, '.po', 'agent');
  const registryFile = path.join(piDirectory, 'server', 'workspaces.json');
  fs.mkdirSync(path.dirname(registryFile), { recursive: true });
  fs.writeFileSync(registryFile, JSON.stringify(input.seed(root)));
  await input.seedSessions?.(piDirectory, root);
  const telemetry = {
    runInSpan: async (_name: string, _attributes: unknown, operation: () => Promise<unknown>) => operation(),
    recordEvent: async () => undefined,
    recordDebug: async () => undefined,
    flush: async () => undefined,
    shutdown: async () => undefined,
  };
  vi.spyOn(logSink, 'ensureGlobalLogSink').mockResolvedValue(undefined as never);
  vi.spyOn(computers, 'createComputerUseBinding').mockResolvedValue(undefined);
  vi.spyOn(serverLogs, 'createServerTelemetry').mockReturnValue(telemetry as never);
  vi.spyOn(harnessLogs, 'createHarnessTelemetry').mockReturnValue(telemetry as never);
  vi.spyOn(moduleResolution, 'optionalPackageEntry').mockReturnValue(undefined as never);
  vi.spyOn(assemblers, 'resolveExtensionComposition').mockImplementation(({ preset }) => ({
    ...(preset ? { preset: { name: preset } } : {}),
    fingerprint: 'f'.repeat(64),
    packageEntries: [],
    selections: [],
    layers: [],
  }));
  vi.spyOn(webBuilds, 'ensureGlobalWebBuild').mockResolvedValue({ status: 'skipped' } as never);
  vi.spyOn(serverCandidates, 'serverPackageCandidates').mockResolvedValue([]);
  vi.spyOn(mcpCandidates, 'mcpPluginCandidates').mockResolvedValue([]);
  const loadServerPackages = vi
    .spyOn(serverPlugins, 'loadServerPackages')
    .mockImplementation(async (scope) => (scope === 'host' ? loadSandboxDatabase() : { packages: [], entries: [] }));
  vi.spyOn(mcp, 'loadMcpPlugins').mockResolvedValue({ plugins: [] } as never);
  vi.spyOn(web, 'createWebCompositions').mockReturnValue({
    prepare: async () => true,
    publishShell() {},
    publish() {},
    remove() {},
    removeNative() {},
    get() {},
    getNative() {},
    apps() {},
    publicKey() {},
    shellTrust() {},
    close: async () => undefined,
  } as never);
  vi.spyOn(remotes, 'createRemoteRuntime').mockReturnValue({ close: async () => undefined } as never);
  vi.spyOn(liveActivityPush, 'subscribeLiveActivityPush').mockReturnValue({ enrolled: vi.fn(), stop: vi.fn() });
  // A root's global plugin registers its provider while the global scope loads; the double registers here.
  let sandboxes: ReturnType<typeof sandboxModule.createWorkspaceSandboxRegistry> | undefined;
  const createRegistry = sandboxModule.createWorkspaceSandboxRegistry;
  vi.spyOn(sandboxModule, 'createWorkspaceSandboxRegistry').mockImplementation(() => {
    sandboxes = createRegistry();
    for (const id of input.providers ?? [])
      sandboxes.register({
        id,
        ...(input.onCleanStop === undefined ? {} : { onCleanStop: input.onCleanStop }),
        ...(input.endpoint === undefined ? {} : { endpoint: input.endpoint }),
        ...input.handoff,
        ...input.reports,
      });
    return sandboxes;
  });
  // The idle restart's own trigger, so a test can request the exit-75 restart without superseding extensions.
  let requestIdleRestart: (() => void) | undefined;
  let idleBusy: (() => Promise<boolean>) | undefined;
  const createIdleRestart = idleRestarts.createIdleRestart;
  vi.spyOn(idleRestarts, 'createIdleRestart').mockImplementation((options) => {
    const idle = createIdleRestart({ ...options, debounceMs: 20 });
    requestIdleRestart = () => idle.requestWhenIdle();
    idleBusy = options.busy;
    return idle;
  });
  let checkAllScopes: (() => Promise<void>) | undefined;
  let contextId = 0;
  const buildContext = vi.spyOn(contexts, 'buildHarnessContext').mockImplementation(async (options) => {
    const environment = { ...options.environment };
    const files = cliHost.files(root);
    await createHarnessSessionAsync(
      files,
      { ...(await loadHarnessStateAsync(files, environment, BACKGROUND_CONTEXT, undefined, path)).state, root },
      { directory: path.join(root, 'harness', String(++contextId)), environment, pid: process.pid },
      BACKGROUND_CONTEXT,
      path,
    );
    return {
      options,
      environment,
      resources: { temporaryDirectory: path.join(root, 'harness', String(contextId)) },
      selectedLayers: [],
      cleanup: async () => undefined,
    } as unknown as contexts.HarnessContext;
  });
  let hub: hubs.HeadlessHub | undefined;
  let serveScope: MockInstance<hubs.HeadlessHub['serveScope']> | undefined;
  const originalHub = hubs.createHeadlessHub;
  const launch = vi.fn(
    async (options: Parameters<hubs.HeadlessHub['create']>[0]) =>
      ({
        id: options.sessionId,
        cwd: options.cwd,
        workspaceId: options.workspaceId,
        name: options.sessionName,
        createdAt: new Date().toISOString(),
      }) as never,
  );
  vi.spyOn(hubs, 'createHeadlessHub').mockImplementation((options) => {
    hub = originalHub(options);
    vi.spyOn(hub, 'create').mockImplementation(launch);
    serveScope = vi.spyOn(hub, 'serveScope');
    return hub;
  });
  let resolveListening!: () => void;
  const ready = new Promise<void>((resolve) => {
    resolveListening = resolve;
  });
  const listening = vi.spyOn(servers, 'serveHeadlessServer').mockImplementation(async () => {
    resolveListening();
    return { url: 'http://localhost', close: async () => undefined } as never;
  });
  const cwd = input.cwd(root);
  const running = runServerRuntime(
    { noSession: input.noSession, tokenFile, launchArgs: input.launchArgs ?? [], sessionName: 'initial', webPort: 0 },
    {
      cwd,
      environment: { HOME: homeDirectory, PI_CODING_AGENT_DIR: piDirectory, PO_AUTO_SYNC: '0' },
      signal: controller.signal,
      notice: () => undefined,
      ...(input.automation === undefined ? {} : { automation: input.automation }),
      onExtensionCheck: (check) => {
        checkAllScopes = check;
      },
      resolveHarnessOptions: ({ cwd: from, environment }) =>
        ({ repoRoot: from ?? cwd, cwd: from ?? cwd, environment, hooks: false, launch: {}, ...input.harness }) as never,
    },
  );
  const settled = running.then(
    () => undefined,
    (error: unknown) => error,
  );
  const exitCode = running.then(
    (code) => code,
    () => undefined,
  );
  return {
    root,
    registryFile,
    listening,
    async waitUntilListening() {
      await Promise.race([
        ready,
        running.then((code) => {
          throw new Error(`Server exited with ${String(code)} before listening.`);
        }),
      ]);
      expect(listening).toHaveBeenCalledOnce();
    },
    launch,
    buildContext,
    loadServerPackages,
    hub: () => hub!,
    serveScope: () => serveScope!,
    sandboxes: () => sandboxes!,
    exitCode,
    abort: (reason?: unknown) => controller.abort(reason),
    idleRestart: () => requestIdleRestart!(),
    idleBusy: () => idleBusy!(),
    checkAllScopes: () => checkAllScopes!(),
    piDirectory,
    records: () =>
      JSON.parse(fs.readFileSync(registryFile, 'utf8')) as {
        id: string;
        root: string;
        name?: string;
        sandbox?: string;
      }[],
    async stop() {
      controller.abort();
      await settled;
      fs.rmSync(root, { recursive: true, force: true });
    },
    settled,
  };
}

it('activates only owner-approved repository members and suspends them when the declaration changes', async () => {
  const coordinator = 'app';
  const members = ['docs', 'tools'];
  const unrelated = 'outside';
  const declaration = (root: string) => path.join(root, 'repo', '.po', 'workspaces.yaml');
  const inventory = 'workspaces: [{name: app}, {name: docs}, {name: tools}]\n';
  const run = await startRuntime({
    noSession: true,
    cwd: (root) => path.join(root, unrelated),
    seed(root) {
      const repo = repository(path.join(root, 'repo'));
      fs.mkdirSync(path.dirname(declaration(root)), { recursive: true });
      fs.writeFileSync(declaration(root), `${inventory}coordination: {coordinator: app, members: [docs, tools]}\n`);
      return [
        ...[coordinator, ...members].map((id) => ({ id, root: repo, declaration: id })),
        { id: unrelated, root: repository(path.join(root, unrelated)) },
      ];
    },
  });
  try {
    await run.waitUntilListening();
    const workspace = (id: string) =>
      run
        .hub()
        .workspaces()
        .find((entry) => entry.id === id);
    await vi.waitFor(() => expect(workspace(coordinator)?.available).toBe(true));
    const options = run.listening.mock.calls[0]![0];
    const setCoordination = options.setWorkspaceCoordination!;
    const readReview = async () =>
      (await options.workspaceCoordination!([coordinator, ...members, unrelated], true)).reviews[0]!;
    for (const id of members) expect(workspace(id)?.reportsTo).toBeUndefined();
    const topic = 'host:workspace-coordination';
    const revision = () => run.hub().revisions?.()[topic] ?? 0;
    const { reviewToken } = await readReview();
    const beforeApproval = revision();
    await expect(
      setCoordination(coordinator, { members: [...members, unrelated] }, reviewToken),
    ).resolves.toHaveProperty('error');
    await expect(setCoordination(coordinator, { members }, reviewToken)).resolves.toHaveProperty(
      'workspace.id',
      coordinator,
    );
    expect(revision()).toBeGreaterThan(beforeApproval);
    expect(run.records().find(({ id }) => id === coordinator)).toMatchObject({ coordination: { members } });
    for (const id of members) expect(workspace(id)?.reportsTo).toEqual({ workspaceId: coordinator });
    expect(workspace(unrelated)?.reportsTo).toBeUndefined();

    const approved = await readReview();
    const beforeDrift = revision();
    fs.writeFileSync(declaration(run.root), 'workspaces: [');
    await expect(setCoordination(coordinator, { members }, approved.reviewToken)).resolves.toHaveProperty(
      'stale',
      true,
    );
    await expect(setCoordination(coordinator, null, approved.reviewToken)).resolves.toHaveProperty('stale', true);
    expect(revision()).toBeGreaterThan(beforeDrift);
    for (const id of members) expect(workspace(id)?.reportsTo).toEqual({ workspaceId: coordinator, suspended: true });
    const beforeReread = revision();
    const unreadable = await readReview();
    expect(revision()).toBe(beforeReread);
    expect(unreadable.permittedActions).toEqual({ approve: false, clear: true });
    await expect(setCoordination(coordinator, null, unreadable.reviewToken)).resolves.toHaveProperty(
      'workspace.id',
      coordinator,
    );
    for (const id of members) expect(workspace(id)?.reportsTo).toBeUndefined();
  } finally {
    await run.stop();
  }
});

it('reads saved host history while a restart is still readmitting the workspace, never a stopped sandbox', async () => {
  const page = { items: [], olderCursor: null };
  const read = vi.spyOn(sessionHistory, 'readTranscriptItemsSqlite').mockResolvedValue(page as never);
  const run = await startRuntime({
    noSession: true,
    cwd: (root) => repository(path.join(root, 'elsewhere')),
    seed: (root) => [
      { id: 'local', root: repository(path.join(root, 'local')) },
      { id: 'boxed', root: repository(path.join(root, 'boxed')), sandbox: 'container' },
    ],
  });
  // Holds the window between listen and admission open.
  let admit!: () => void;
  const held = new Promise<void>((resolve) => {
    admit = resolve;
  });
  const localRoot = path.join(run.root, 'local');
  run.loadServerPackages.mockImplementation(async (input) => {
    if (input === 'host') return loadSandboxDatabase();
    if (JSON.stringify(input).includes(localRoot)) await held;
    return { packages: [], entries: [] } as never;
  });
  const local = () =>
    run
      .hub()
      .workspaces()
      .find((workspace) => workspace.id === 'local');
  try {
    await run.waitUntilListening();
    const options = run.listening.mock.calls[0]![0];
    const saved = (id: string) => ({
      sessionId: 's',
      workspaceId: id,
      cwd: path.join(run.root, id),
      repoRoot: path.join(run.root, id),
      groupingRoot: path.join(run.root, id),
      name: 'Saved',
      createdAt: 'then',
    });
    const readPage = (record: ReturnType<typeof saved>) =>
      options.readDormantTranscript!(record, { format: 'items-v1' }, {} as never);
    expect(local()?.available).toBe(false);
    await expect(readPage(saved('local'))).resolves.toBe(page);
    expect(local()?.available).toBe(false);
    expect(read.mock.calls[0]!.at(-1)).toEqual({
      sessionId: 's',
      workspaceId: 'local',
      workspaceRoot: localRoot,
      groupingRoot: localRoot,
    });
    read.mockClear();
    await expect(readPage({ ...saved('local'), repoRoot: path.join(run.root, 'boxed') })).rejects.toThrow(
      'Saved transcript checkout has changed.',
    );
    await expect(readPage(saved('boxed'))).rejects.toThrow('Saved transcript unavailable.');
    expect(read).not.toHaveBeenCalled();
    admit();
    await vi.waitFor(() => expect(local()?.available).toBe(true));
  } finally {
    admit();
    await run.stop();
  }
});

describe('sandboxed workspaces on the server', () => {
  it('registers a sandboxed workspace unavailable without a marker or a served scope, and refuses its sessions', async () => {
    const run = await startRuntime({
      noSession: true,
      cwd: (root) => repository(path.join(root, 'local')),
      seed: (root) => [
        { id: 'local', root: path.join(root, 'local') },
        { id: 'boxed', root: repository(path.join(root, 'boxed')), name: 'Boxed', sandbox: 'container' },
      ],
    });
    try {
      await run.waitUntilListening();
      const hub = run.hub();
      await vi.waitFor(() =>
        expect(hub.workspaces().find((workspace) => workspace.id === 'local')?.available).toBe(true),
      );
      const boxedRoot = path.join(run.root, 'boxed');

      // No provider named 'container' loaded, so the sandbox cannot run, and the workspace says why.
      expect(hub.workspaces().find((workspace) => workspace.id === 'boxed')).toEqual({
        id: 'boxed',
        root: boxedRoot,
        name: 'Boxed',
        sandbox: 'container',
        sandboxState: 'unavailable',
        sandboxReason: "The sandbox provider 'container' is not installed.",
        available: false,
      });
      // The host never touched the repository's git data, and never loaded or served the workspace.
      expect(fs.existsSync(path.join(boxedRoot, '.git', 'po-workspace-id'))).toBe(false);
      expect(fs.readFileSync(path.join(run.root, 'local', '.git', 'po-workspace-id'), 'utf8').trim()).toBe('local');
      const served = run.serveScope().mock.calls.map(([context]) => (context as { workspaceId?: string }).workspaceId);
      expect(served).toContain('local');
      expect(served).not.toContain('boxed');
      expect(run.loadServerPackages.mock.calls.map(([input]) => JSON.stringify(input))).not.toContainEqual(
        expect.stringContaining(boxedRoot),
      );

      // Admitting it again, by root or by a subfolder, changes nothing and stays unavailable.
      fs.mkdirSync(path.join(boxedRoot, 'src'));
      for (const root of [boxedRoot, path.join(boxedRoot, 'src')])
        expect(await hub.admitWorkspace({ root })).toMatchObject({
          id: 'boxed',
          available: false,
          sandbox: 'container',
        });
      expect(fs.existsSync(path.join(boxedRoot, '.git', 'po-workspace-id'))).toBe(false);
      expect(
        run.serveScope().mock.calls.map(([context]) => (context as { workspaceId?: string }).workspaceId),
      ).not.toContain('boxed');
      expect(run.records().find((record) => record.id === 'boxed')).toEqual({
        id: 'boxed',
        root: boxedRoot,
        name: 'Boxed',
        sandbox: 'container',
      });

      // Every way into openSession refuses before any host preparation.
      run.buildContext.mockClear();
      for (const cwd of [boxedRoot, path.join(boxedRoot, 'src')])
        await expect(hub.sessionService.create({ cwd, name: 'boxed' })).rejects.toThrow(REFUSAL);
      expect(run.buildContext).not.toHaveBeenCalled();
      expect(run.launch).not.toHaveBeenCalled();

      // A local workspace still opens.
      await hub.sessionService.create({ cwd: path.join(run.root, 'local'), name: 'local' });
      expect(run.launch).toHaveBeenCalledOnce();

      // Its settings still answer on the host, read from and written to its own `.po` YAML as data, so the person
      // can see them and switch its sandbox off; its scope is still never served.
      const settings = (pathname: string, init?: RequestInit) =>
        hub.requestApi(
          { scope: 'workspace', workspaceId: 'boxed' },
          'settings',
          new Request(`http://po.local${pathname}`, init),
        );
      const listed = (await (await settings('/repositories')).json()) as { repositories: { id: string }[] };
      expect(listed.repositories.map((entry) => entry.id).sort()).toEqual(['boxed', 'local']);
      const read = await settings('/repository');
      const view = (await read.json()) as { repository: { id: string; path: string }; hash: string };
      expect(read.status).toBe(200);
      expect(view.repository).toMatchObject({ id: 'boxed', path: boxedRoot });
      const written = await settings('/value', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          scope: 'repository',
          repoRoot: boxedRoot,
          keyPath: ['selection', 'preset'],
          value: 'minimal',
          expectedHash: view.hash,
        }),
      });
      expect(written.status, await written.clone().text()).toBe(200);
      expect(fs.readFileSync(path.join(boxedRoot, '.po', 'config.yaml'), 'utf8')).toContain('preset: minimal');
      // Another host API of the workspace is not answered, and no scope or marker appeared.
      expect(
        (await hub.requestApi({ scope: 'workspace', workspaceId: 'boxed' }, 'git', new Request('http://po.local/')))
          .status,
      ).toBe(404);
      expect(
        run.serveScope().mock.calls.map(([context]) => (context as { workspaceId?: string }).workspaceId),
      ).not.toContain('boxed');
      expect(fs.existsSync(path.join(boxedRoot, '.git', 'po-workspace-id'))).toBe(false);
      // The composition catalog lists it with no host plugins, so its container sessions still mount their panels.
      const options = run.listening.mock.calls[0]![0] as servers.HeadlessServerOptions;
      const catalog = (await options.compositions?.({ nativeClient: false })) as {
        host?: unknown;
        nativeHost?: unknown;
        workspaces: { id: string; webComposition?: unknown; nativeComposition?: unknown }[];
      };
      expect(catalog.nativeHost).toBeNull();
      expect(catalog.workspaces.find((entry) => entry.id === 'boxed')).toMatchObject({
        webComposition: null,
        nativeComposition: null,
      });
      const localWeb = catalog.workspaces.find((entry) => entry.id === 'local');
      expect(localWeb?.nativeComposition).toBeNull();

      const nativeCatalog = (await options.compositions?.({ nativeClient: true })) as {
        host?: unknown;
        nativeHost?: unknown;
        workspaces: { id: string; webComposition?: unknown; nativeComposition?: unknown }[];
      };
      expect(nativeCatalog.host).toBeNull();
      const localNative = nativeCatalog.workspaces.find((entry) => entry.id === 'local');
      expect(localNative?.webComposition).toBeNull();
    } finally {
      await run.stop();
    }
  });

  it('refuses a session in a worktree whose marker names a sandboxed workspace', async () => {
    const run = await startRuntime({
      noSession: true,
      cwd: (root) => repository(path.join(root, 'local')),
      seed: (root) => [
        { id: 'local', root: path.join(root, 'local') },
        { id: 'boxed', root: repository(path.join(root, 'boxed')), sandbox: 'container' },
      ],
    });
    try {
      await run.waitUntilListening();
      await vi.waitFor(() =>
        expect(
          run
            .hub()
            .workspaces()
            .find((workspace) => workspace.id === 'local')?.available,
        ).toBe(true),
      );
      const boxedRoot = path.join(run.root, 'boxed');
      fs.writeFileSync(path.join(boxedRoot, '.git', 'po-workspace-id'), 'boxed\n');
      const checkout = path.join(run.root, 'checkout');
      fs.mkdirSync(checkout);
      fs.writeFileSync(path.join(checkout, '.git'), `gitdir: ${path.join(boxedRoot, '.git')}\n`);

      await expect(run.hub().sessionService.create({ cwd: checkout, name: 'checkout' })).rejects.toThrow(REFUSAL);
      expect(run.launch).not.toHaveBeenCalled();
    } finally {
      await run.stop();
    }
  });

  it('refuses the launch-time session when its folder is a sandboxed workspace', async () => {
    const run = await startRuntime({
      noSession: false,
      cwd: (root) => repository(path.join(root, 'boxed')),
      seed: (root) => [{ id: 'boxed', root: path.join(root, 'boxed'), sandbox: 'container' }],
    });
    try {
      await expect(run.settled).resolves.toMatchObject({ message: REFUSAL });
      expect(run.buildContext).not.toHaveBeenCalled();
      expect(run.launch).not.toHaveBeenCalled();
      expect(fs.existsSync(path.join(run.root, 'boxed', '.git', 'po-workspace-id'))).toBe(false);
    } finally {
      await run.stop();
    }
  });

  it('binds the provider registry on the global scope and closes it once the scope is served', async () => {
    const run = await startRuntime({
      noSession: true,
      cwd: (root) => repository(path.join(root, 'local')),
      seed: (root) => [{ id: 'local', root: path.join(root, 'local') }],
      providers: ['container'],
    });
    try {
      await run.waitUntilListening();
      const scope = await run.hub().sessionParentScope(undefined);
      const bound = scope.resolve(sandboxModule.PO_WORKSPACE_SANDBOXES_CONTRACT);
      expect(bound).toBe(run.sandboxes());
      expect(bound?.get('container')).toEqual({ id: 'container' });
      expect(() => bound?.register({ id: 'late' })).toThrow('after the registry closed');
    } finally {
      await run.stop();
    }
  });

  it('sets a sandbox through the server option only for a registered provider, and clears it back to local', async () => {
    const run = await startRuntime({
      noSession: true,
      cwd: (root) => repository(path.join(root, 'local')),
      seed: (root) => [{ id: 'local', root: path.join(root, 'local'), name: 'Local' }],
      providers: ['container'],
    });
    try {
      await run.waitUntilListening();
      await vi.waitFor(() =>
        expect(
          run
            .hub()
            .workspaces()
            .find((workspace) => workspace.id === 'local')?.available,
        ).toBe(true),
      );
      const options = run.listening.mock.calls[0]![0] as servers.HeadlessServerOptions;
      const set = options.setWorkspaceSandbox!;

      expect(await set('missing', 'container')).toEqual({ error: 'Workspace not found.' });
      expect(await set('local', 'nowhere')).toEqual({ error: "Sandbox provider 'nowhere' is not registered." });
      expect(run.records()).toEqual([{ id: 'local', root: path.join(run.root, 'local'), name: 'Local' }]);

      const boxed = { id: 'local', root: path.join(run.root, 'local'), name: 'Local', sandbox: 'container' };
      expect(await set('local', 'container')).toEqual({ workspace: { ...boxed, available: false } });
      expect(run.records()).toEqual([boxed]);
      expect(
        run
          .hub()
          .workspaces()
          .find((workspace) => workspace.id === 'local'),
      ).toEqual({ ...boxed, available: false });
      await expect(
        run.hub().sessionService.create({ cwd: path.join(run.root, 'local'), name: 'refused' }),
      ).rejects.toThrow(REFUSAL);

      const cleared = await set('local', null);
      expect(cleared).toMatchObject({ workspace: { id: 'local', available: true } });
      expect(run.records()).toEqual([{ id: 'local', root: path.join(run.root, 'local'), name: 'Local' }]);
      expect(
        run
          .hub()
          .workspaces()
          .find((workspace) => workspace.id === 'local')?.sandbox,
      ).toBeUndefined();
    } finally {
      await run.stop();
    }
  });

  it('hands saved sessions into the sandbox before it starts, freezes the host scope, and takes them back after a stop', async () => {
    const events: string[] = [];
    let sandboxHome = '';
    const durable = (agentDir: string, id: string) =>
      path.join(agentDir, 'server', 'sessions', 'durable-v1', `${id}.sqlite`);
    const run = await startRuntime({
      noSession: true,
      cwd: (root) => repository(path.join(root, 'local')),
      seed: (root) => {
        sandboxHome = path.join(root, 'home', '.po', 'sandboxes', 'local');
        // A saved host session of the workspace: its database and its dormant record.
        const agentDir = path.join(root, 'home', '.po', 'agent');
        fs.mkdirSync(path.dirname(durable(agentDir, 's1')), { recursive: true });
        fs.writeFileSync(durable(agentDir, 's1'), 'db');
        return [{ id: 'local', root: path.join(root, 'local'), name: 'Local' }];
      },
      async seedSessions(agentDir, root) {
        const db = createPoDb({
          database: await openNodeSqliteDatabase(path.join(path.dirname(agentDir), ...PO_DB_FILE)),
        });
        try {
          await migrationRunner(db, [
            {
              ownerPackage: '@agimon-ai/po-registry',
              required: true,
              contributions: registryMigrations,
              models: registryModels,
            },
          ]).apply();
          const sessions = createOpenSessionRegistry();
          await sessions.hydrate(createRegistryStore(db, agentDir).sessions, agentDir);
          expect(
            await sessions.add({
              sessionId: 's1',
              workspaceId: 'local',
              cwd: path.join(root, 'local'),
              name: 's1',
              createdAt: '2026-01-01T00:00:00.000Z',
            }),
          ).toBeTruthy();
        } finally {
          await db.close();
        }
      },
      providers: ['container'],
      handoff: {
        sessionHome: async () => {
          fs.mkdirSync(sandboxHome, { recursive: true });
          return fs.realpathSync(sandboxHome);
        },
        start: async () => {
          events.push(`start moved=${String(fs.existsSync(durable(path.join(sandboxHome, 'agent'), 's1')))}`);
          events.push(`start records=${(await sessionIds(sandboxHome, 'sandbox')).join(',')}`);
        },
        stop: async () => {
          events.push(`stop inP=${String(fs.existsSync(durable(path.join(sandboxHome, 'agent'), 's1')))}`);
        },
      },
    });
    try {
      await run.waitUntilListening();
      await vi.waitFor(() =>
        expect(
          run
            .hub()
            .workspaces()
            .find((workspace) => workspace.id === 'local')?.available,
        ).toBe(true),
      );
      const localRoot = path.join(run.root, 'local');
      const options = run.listening.mock.calls[0]![0] as servers.HeadlessServerOptions;

      const set = options.setWorkspaceSandbox!;
      expect(await set('local', 'container')).toMatchObject({ workspace: { id: 'local', sandbox: 'container' } });
      // Stopped first, then the database and the record were in P before the sandbox started.
      expect(events).toEqual(['stop inP=false', 'start moved=true', 'start records=s1']);
      expect(fs.existsSync(durable(run.piDirectory, 's1'))).toBe(false);
      expect(await sessionIds(path.dirname(run.piDirectory))).toEqual([]);

      // Switching off: the sandbox stops before anything leaves P; the workspace is local again.
      events.length = 0;
      expect(await set('local', null)).toMatchObject({ workspace: { id: 'local', available: true } });
      expect(events).toEqual(['stop inP=true']);
      expect(fs.readFileSync(durable(run.piDirectory, 's1'), 'utf8')).toBe('db');
      expect(fs.existsSync(durable(path.join(sandboxHome, 'agent'), 's1'))).toBe(false);
      expect(await sessionIds(sandboxHome, 'sandbox')).toEqual([]);
      // This stand-in database is not a valid durable session, so its record is not imported.
      expect(await sessionIds(path.dirname(run.piDirectory))).toEqual([]);

      expect(await set('local', 'container')).toMatchObject({ workspace: { id: 'local', sandbox: 'container' } });
      // The frozen host scope does not reload on a watched change.
      run.loadServerPackages.mockClear();
      await run.checkAllScopes();
      expect(run.loadServerPackages.mock.calls.map(([input]) => JSON.stringify(input))).not.toContainEqual(
        expect.stringContaining(localRoot),
      );
    } finally {
      await run.stop();
    }
  });

  it('routes a contained session into its running sandbox through a mirror, never through host records', async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sandbox-routed-')));
    const boxedRoot = repository(path.join(root, 'boxed'));
    const sandbox = await fakeSandbox('boxed', boxedRoot);
    const run = await startRuntime({
      noSession: true,
      cwd: (base) => repository(path.join(base, 'local')),
      seed: (base) => [
        { id: 'local', root: path.join(base, 'local') },
        { id: 'boxed', root: boxedRoot, sandbox: 'container' },
      ],
      providers: ['container'],
      endpoint: sandbox.endpoint,
    });
    try {
      await run.waitUntilListening();
      const hub = run.hub();
      // Linked: the contained workspace is available on the host, still without a served scope or marker.
      await vi.waitFor(() =>
        expect(hub.workspaces().find((workspace) => workspace.id === 'boxed')?.available).toBe(true),
      );
      expect(
        run.serveScope().mock.calls.map(([context]) => (context as { workspaceId?: string }).workspaceId),
      ).not.toContain('boxed');

      run.buildContext.mockClear();
      const opened = await hub.sessionService.create({ cwd: boxedRoot, name: 'boxed session' });
      expect(opened).toEqual({ sessionId: 'box-1', cwd: boxedRoot, workspaceId: 'boxed' });
      expect(run.buildContext).not.toHaveBeenCalled();
      expect(run.launch).not.toHaveBeenCalled();
      expect(hub.session('box-1')?.host.agentSession).toBeDefined();
      expect(sandbox.hub.session('box-1')).toBeDefined();

      // Never a host record: not persisted, not dormant on the host, not in the host recovery file.
      const options = run.listening.mock.calls[0]![0] as servers.HeadlessServerOptions;
      expect(options.isSessionPersisted?.('box-1', boxedRoot)).toBe(false);
      expect(options.dormantSessions?.().map((record) => record.sessionId)).not.toContain('box-1');
      const recovery = path.join(run.piDirectory, 'server');
      for (const file of fs.readdirSync(recovery))
        expect(fs.readFileSync(path.join(recovery, file), 'utf8'), file).not.toContain('box-1');
      // A live mirror holds an idle restart.
      await expect(run.idleBusy()).resolves.toBe(true);

      // Closing on the host closes it in the sandbox.
      await hub.closeSession('box-1');
      expect(sandbox.hub.session('box-1')).toBeUndefined();
      await expect(run.idleBusy()).resolves.toBe(false);

      // A host stop lets mirrors go without closing the sandbox's sessions.
      await hub.sessionService.create({ cwd: boxedRoot, name: 'kept' });
      run.abort();
      await run.exitCode;
      expect(sandbox.hub.session('box-2')).toBeDefined();
    } finally {
      await run.stop();
      await sandbox.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('opens the launch-time session of a sandboxed folder in its sandbox with the launch model and thinking level', async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sandbox-launch-')));
    const boxedRoot = repository(path.join(root, 'boxed'));
    const sandbox = await fakeSandbox('boxed', boxedRoot);
    const run = await startRuntime({
      noSession: false,
      cwd: () => boxedRoot,
      seed: () => [{ id: 'boxed', root: boxedRoot, sandbox: 'container' }],
      providers: ['container'],
      endpoint: sandbox.endpoint,
      launchArgs: ['--preset', 'minimal', '--model', 'fake/echo', '--thinking', 'high'],
      harness: { preset: 'minimal', launch: { model: 'fake/echo', thinking: 'high' } },
    });
    try {
      await run.waitUntilListening();
      expect(sandbox.requests).toHaveLength(1);
      expect(sandbox.requests[0]).toMatchObject({
        cwd: boxedRoot,
        name: 'initial',
        selection: { preset: 'minimal' },
        model: 'fake/echo',
        thinking: 'high',
      });
      expect(run.buildContext).not.toHaveBeenCalled();
      expect(run.launch).not.toHaveBeenCalled();
    } finally {
      await run.stop();
      await sandbox.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('shows on a local workspace why the sandbox provider cannot run it, live', async () => {
    let availability: { available: true } | { available: false; reason: string } | undefined;
    const listeners = new Set<() => void>();
    const run = await startRuntime({
      noSession: true,
      cwd: (root) => repository(path.join(root, 'local')),
      seed: (root) => [{ id: 'local', root: path.join(root, 'local'), name: 'Local' }],
      providers: ['container'],
      reports: {
        availability: () => availability,
        onStatusChange: (listener) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      },
    });
    const local = () =>
      run
        .hub()
        .workspaces()
        .find((workspace) => workspace.id === 'local');
    try {
      await run.waitUntilListening();
      await vi.waitFor(() => expect(local()?.available).toBe(true));
      // Still checking: nothing stands in the way yet.
      expect(local()?.sandboxState).toBeUndefined();
      availability = { available: false, reason: 'Docker is not running.' };
      for (const listener of listeners) listener();
      expect(local()).toMatchObject({
        available: true,
        sandboxState: 'unavailable',
        sandboxReason: 'Docker is not running.',
      });
      // Switching on is refused before any session moves, and the workspace stays local.
      const set = (run.listening.mock.calls[0]![0] as servers.HeadlessServerOptions).setWorkspaceSandbox!;
      expect(await set('local', 'container')).toEqual({ error: 'Docker is not running.' });
      expect(local()).not.toHaveProperty('sandbox');
      availability = { available: true };
      for (const listener of listeners) listener();
      expect(local()).not.toHaveProperty('sandboxState');
      expect(local()).not.toHaveProperty('sandboxReason');
    } finally {
      await run.stop();
    }
  });

  it('shows on a local workspace that no sandbox provider is loaded, and keeps the workspace usable', async () => {
    const run = await startRuntime({
      noSession: true,
      cwd: (root) => repository(path.join(root, 'local')),
      seed: (root) => [{ id: 'local', root: path.join(root, 'local'), name: 'Local' }],
    });
    try {
      await run.waitUntilListening();
      await vi.waitFor(() =>
        expect(
          run
            .hub()
            .workspaces()
            .find((workspace) => workspace.id === 'local'),
        ).toMatchObject({
          available: true,
          sandboxState: 'unavailable',
          sandboxReason: 'No sandbox provider is loaded. Turn on Help mode and ask Po to check the sandbox setup.',
        }),
      );
      // Switching on is still refused, and the workspace stays local.
      const set = (run.listening.mock.calls[0]![0] as servers.HeadlessServerOptions).setWorkspaceSandbox!;
      expect(await set('local', 'container')).toEqual({ error: "Sandbox provider 'container' is not registered." });
    } finally {
      await run.stop();
    }
  });

  it('reports starting then running on a switch on, stopping then nothing on a switch off, and a failed switch', async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sandbox-status-')));
    const localRoot = repository(path.join(root, 'local'));
    const sandbox = await fakeSandbox('local', localRoot);
    let running = false;
    let stopFailure: Error | undefined;
    const run = await startRuntime({
      noSession: true,
      cwd: () => localRoot,
      seed: () => [{ id: 'local', root: localRoot, name: 'Local' }],
      providers: ['container'],
      endpoint: async () => (running ? sandbox.endpoint() : undefined),
      handoff: {
        sessionHome: async () => {
          const home = path.join(root, 'sandbox-home');
          fs.mkdirSync(home, { recursive: true });
          return fs.realpathSync(home);
        },
        start: async () => {
          running = true;
        },
        stop: async () => {
          if (stopFailure !== undefined) throw stopFailure;
          running = false;
        },
      },
    });
    const states: string[] = [];
    try {
      await run.waitUntilListening();
      const hub = run.hub();
      await vi.waitFor(() =>
        expect(hub.workspaces().find((workspace) => workspace.id === 'local')?.available).toBe(true),
      );
      hub.onEvent((event) => {
        if (event.kind === 'workspace_upsert' && event.workspace.id === 'local')
          states.push(event.workspace.sandboxState ?? 'none');
      });
      const set = (run.listening.mock.calls[0]![0] as servers.HeadlessServerOptions).setWorkspaceSandbox!;

      expect(await set('local', 'container')).toMatchObject({
        workspace: { id: 'local', sandbox: 'container', sandboxState: 'starting' },
      });
      await vi.waitFor(() => expect(states.at(-1)).toBe('running'));
      expect(states).toEqual(['starting', 'running']);
      expect(hub.workspaces().find((workspace) => workspace.id === 'local')).toMatchObject({
        available: true,
        sandboxState: 'running',
      });

      // A switch off the sandbox refuses: the workspace stays sandboxed, failed with the reason, and links again.
      states.length = 0;
      stopFailure = new Error('The engine refused the stop.');
      expect(await set('local', null)).toEqual({
        error: "The workspace's sessions could not leave its sandbox: The engine refused the stop.",
      });
      expect(states.slice(0, 2)).toEqual(['stopping', 'failed']);
      expect(run.records()[0]).toMatchObject({ sandbox: 'container' });
      await vi.waitFor(() => expect(states.at(-1)).toBe('running'));

      states.length = 0;
      stopFailure = undefined;
      expect(await set('local', null)).toMatchObject({ workspace: { id: 'local', available: true } });
      expect(states[0]).toBe('stopping');
      expect(states.at(-1)).toBe('none');
      expect(hub.workspaces().find((workspace) => workspace.id === 'local')).not.toHaveProperty('sandboxState');
    } finally {
      await run.stop();
      await sandbox.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('binds no sandbox registry and stops nothing in a one-shot automation run', async () => {
    const onCleanStop = vi.fn(async () => undefined);
    let scopeResolved: unknown = 'unread';
    const run = await startRuntime({
      noSession: true,
      cwd: (root) => repository(path.join(root, 'local')),
      seed: (root) => [{ id: 'local', root: path.join(root, 'local') }],
      providers: ['container'],
      onCleanStop,
      automation: async ({ hub }) => {
        scopeResolved = (await hub.sessionParentScope(undefined)).resolve(
          sandboxModule.PO_WORKSPACE_SANDBOXES_CONTRACT,
        );
        return 0;
      },
    });
    try {
      await expect(run.exitCode).resolves.toBe(0);
      expect(scopeResolved).toBeUndefined();
      expect(onCleanStop).not.toHaveBeenCalled();
    } finally {
      await run.stop();
    }
  });

  describe("the sandbox providers' clean-stop hook", () => {
    const start = (onCleanStop: () => Promise<void>) =>
      startRuntime({
        noSession: true,
        cwd: (root) => repository(path.join(root, 'local')),
        seed: (root) => [{ id: 'local', root: path.join(root, 'local') }],
        providers: ['container'],
        onCleanStop,
      });

    it('runs once on a clean user stop, before the global scope unloads', async () => {
      let hubClosedFirst: boolean | undefined;
      let hubClose: MockInstance<hubs.HeadlessHub['close']> | undefined;
      const onCleanStop = vi.fn(async () => {
        hubClosedFirst = (hubClose?.mock.calls.length ?? 0) > 0;
      });
      const run = await start(onCleanStop);
      try {
        await run.waitUntilListening();
        hubClose = vi.spyOn(run.hub(), 'close');
        expect(onCleanStop).not.toHaveBeenCalled();
        run.abort();
        await expect(run.exitCode).resolves.toBe(0);
        expect(onCleanStop).toHaveBeenCalledOnce();
        // The hub closing disposes the global scope, and with it the provider's lifecycle.
        expect(hubClosedFirst).toBe(false);
        expect(hubClose).toHaveBeenCalledOnce();
      } finally {
        await run.stop();
      }
    });

    it('never runs on an idle restart (exit 75)', async () => {
      const onCleanStop = vi.fn(async () => undefined);
      const run = await start(onCleanStop);
      try {
        await run.waitUntilListening();
        run.idleRestart();
        await expect(run.exitCode).resolves.toBe(idleRestarts.RESTART_EXIT_CODE);
        expect(onCleanStop).not.toHaveBeenCalled();
      } finally {
        await run.stop();
      }
    });

    it('never runs on a crash stop', async () => {
      const onCleanStop = vi.fn(async () => undefined);
      const run = await start(onCleanStop);
      try {
        await run.waitUntilListening();
        run.abort('crash');
        await run.exitCode;
        expect(onCleanStop).not.toHaveBeenCalled();
      } finally {
        await run.stop();
      }
    });
  });
});
