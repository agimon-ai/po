import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createCodemodeRegistry } from '@agimon-ai/po-codemode';
import { globalPoConfigDirectory } from '@agimon-ai/po-config/config';
import { sanitizePluginDbPrefix } from '@agimon-ai/po-contract/db';
import { PO_BACKGROUND_WORK_CONTRACT, type BackgroundWorkItem } from '@agimon-ai/po-core/backgroundWork';
import { PO_CODEMODE_CONTRACT } from '@agimon-ai/po-core/codemode';
import { PoHeadlessHost, sessionExtensionReceipt } from '@agimon-ai/po-core/headless';
import * as hubs from '@agimon-ai/po-core/headlessHub';
import type { HeadlessSessionHost, HeadlessSessionHostOptions } from '@agimon-ai/po-core/headlessSessionHost';
import * as sessionManagers from '@agimon-ai/po-core/headlessSessionManager';
import { PO_SELF_IMPROVE_CONTRACT } from '@agimon-ai/po-core/help';
import * as history from '@agimon-ai/po-core/history';
import { MODEL_GATEWAY_FRAME_TYPE, MODEL_GATEWAY_SERVICE } from '@agimon-ai/po-core/modelGateway';
import * as sessionApis from '@agimon-ai/po-core/packageApiServer';
import { defineEffectServerPlugin, defineRoot } from '@agimon-ai/po-core/pluginAbi';
import { PO_REMOTE_ORIGIN_CONTRACT } from '@agimon-ai/po-core/remoteOrigin';
import { PO_SANDBOX_IDENTITY_CONTRACT } from '@agimon-ai/po-core/sandboxIdentity';
import * as serverPlugins from '@agimon-ai/po-core/serverPlugin';
import * as serverLogs from '@agimon-ai/po-core/serverTelemetry';
import { createTestPoDb } from '@agimon-ai/po-db/testing';
import * as moduleResolution from '@agimon-ai/po-host-node/moduleResolution';
import * as web from '@agimon-ai/po-host-node/webCompositions';
import { createWorkspaceRegistryAsync } from '@agimon-ai/po-host-node/workspaceRegistry';
import { PO_ROSTER_PEER_CONTRACT } from '@agimon-ai/po-mesh/rosterPeerLink';
import * as profiles from '@agimon-ai/po-profile';
import { createProfileSources, PROFILE_SOURCES_CONTRACT } from '@agimon-ai/po-profile';
import * as remotes from '@agimon-ai/po-remote';
import * as sessionHistory from '@agimon-ai/po-session/history';
import { PO_VAULT_ACCOUNT_CONTRACT } from '@agimon-ai/po-vault';
import { Effect } from 'effect';
import { afterEach, describe, expect, it, type MockInstance, vi } from 'vitest';

import { cliHost } from '../../src/bin/hostBootstrap';
import * as entries from '../../src/builders/cli/entryResolution';
import * as assemblers from '../../src/builders/cli/extensionAssembler';
import * as harnessContexts from '../../src/builders/cli/harnessContext';
import * as nativeBuilds from '../../src/builders/native';
import * as backgroundSyncs from '../../src/builders/server/backgroundSync';
import * as bundlers from '../../src/builders/server/bundlerService';
import * as computers from '../../src/builders/server/computerUseBinding';
import { CONTAINED_SESSIONS_SERVICE } from '../../src/builders/server/containedSessions';
import { DEFAULT_WORKSPACE_NAME } from '../../src/builders/server/defaultWorkspace';
import * as electrons from '../../src/builders/server/electronBinding';
import * as servers from '../../src/builders/server/headlessServer';
import { createHostModelGateway } from '../../src/builders/server/hostModelGateway';
import * as releases from '../../src/builders/server/idleRelease';
import { readRecycleState, writeRecycleFile } from '../../src/builders/server/idleRestart';
import * as idleRestarts from '../../src/builders/server/idleRestart';
import * as serverCandidates from '../../src/builders/server/index';
import * as liveActivityPush from '../../src/builders/server/liveActivityPush';
import * as logSink from '../../src/builders/server/logSink';
import * as mcpCandidates from '../../src/builders/server/mcpBundle';
import * as mcp from '../../src/builders/server/mcpBundleLoader';
import * as nativePush from '../../src/builders/server/nativePush';
import * as sessionRegistries from '../../src/builders/server/openSessionRegistry';
import { runServerRuntime } from '../../src/builders/server/runtime';
import * as runtimeResources from '../../src/builders/server/runtimeResources';
import * as sandboxRouters from '../../src/builders/server/sandboxRouter';
import * as reloadControllers from '../../src/builders/server/scopeReloadController';
import * as sharedBuildRefreshes from '../../src/builders/server/sharedBuildRefresh';
import type { ServeOptions } from '../../src/builders/server/types';
import * as watchers from '../../src/builders/server/watcherService';
import * as workspaceAdmissions from '../../src/builders/server/workspaceAdmission';
import * as webBuilds from '../../src/builders/web';
import * as harnessLogs from '../../src/composition/runtimeLogSinkTelemetry';
import { loadSandboxDatabase } from '../helpers/sandboxRegistry';

const MAX_PAYLOAD = 8 * 1024 * 1024;

afterEach(() => vi.restoreAllMocks());

/**
 * Runs the real server runtime with `noSession`, so the composition root wires the global scope and the
 * listener. Network, rendering, telemetry and package loading are doubled; background sync is off.
 */
async function startRuntime(
  serve: Pick<ServeOptions, 'contained' | 'workspaceId' | 'host' | 'noSession' | 'safeMode'>,
  hooks: {
    root?: string;
    environment?: NodeJS.ProcessEnv;
    notice?: (message: string) => void;
    incompleteRegistry?: boolean;
    prepare?(root: string, serverDirectory: string, seed: history.OpenSessionRecord[]): Promise<void>;
    onHub?(options: hubs.HeadlessHubOptions): void;
    listen?(): Promise<void>;
    recordEvent?(name: string, attributes?: Record<string, unknown>): void;
    compositions?: Partial<ReturnType<typeof web.createWebCompositions>>;
    workspaceLoadFailures?: number;
    remote?: Partial<ReturnType<typeof remotes.createRemoteRuntime>>;
    liveHost?: (options: HeadlessSessionHostOptions) => Promise<HeadlessSessionHost>;
  } = {},
) {
  const root = hooks.root ?? fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'contained-server-')));
  const homeDirectory = path.join(root, 'home');
  const controller = new AbortController();
  fs.mkdirSync(homeDirectory, { recursive: true });
  const globalRoot = globalPoConfigDirectory(homeDirectory, undefined, cliHost.path);
  fs.mkdirSync(globalRoot, { recursive: true });
  fs.writeFileSync(
    path.join(globalRoot, 'presets.yaml'),
    'defaultPreset: minimal\nlayers: {}\npreset:\n  minimal: []\n',
  );
  const tokenFile = path.join(root, 'token');
  fs.writeFileSync(tokenFile, 'test-token');
  const piDirectory = path.join(homeDirectory, '.po', 'agent');
  fs.mkdirSync(path.join(piDirectory, 'server'), { recursive: true });
  const seed: history.OpenSessionRecord[] = [];
  await hooks.prepare?.(root, path.join(piDirectory, 'server'), seed);
  const create = sessionRegistries.createOpenSessionRegistry;
  let sessions!: ReturnType<typeof create>;
  vi.spyOn(sessionRegistries, 'createOpenSessionRegistry').mockImplementationOnce((options) => {
    sessions = create(options);
    if (hooks.incompleteRegistry) vi.spyOn(sessions, 'complete').mockReturnValue(false);
    if (seed.length) {
      // Commit through a separate facade before the host reads the real migrated store.
      const hydrate = sessions.hydrate.bind(sessions);
      vi.spyOn(sessions, 'hydrate').mockImplementationOnce(async (store, scope) => {
        const writer = create();
        await writer.hydrate(store, scope);
        for (const record of seed) expect(await writer.add(record)).toBe(true);
        return hydrate(store, scope);
      });
    }
    return sessions;
  });
  const telemetry = {
    isLevelEnabled: (level: string) => level !== 'debug' && level !== 'trace',
    runInSpan: async (_name: string, _attributes: unknown, operation: () => Promise<unknown>) => operation(),
    recordEvent: async (name: string, attributes?: Record<string, unknown>) => hooks.recordEvent?.(name, attributes),
    recordDebug: async (name: string, attributes?: Record<string, unknown>) => hooks.recordEvent?.(name, attributes),
    recordError: async () => undefined,
    flush: async () => undefined,
    shutdown: async () => undefined,
  };
  vi.spyOn(sessionHistory, 'readSavedSelection').mockResolvedValue(undefined);
  vi.spyOn(sessionHistory, 'readResumeMetadata').mockResolvedValue({ selection: undefined, origin: {} });
  const logSinkStart = vi.spyOn(logSink, 'ensureGlobalLogSink').mockResolvedValue(undefined as never);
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
  let workspaceLoadFailures = hooks.workspaceLoadFailures ?? 0;
  vi.spyOn(serverPlugins, 'loadServerPackages').mockImplementation(async (scope) => {
    if (scope === 'host') return loadSandboxDatabase();
    if (scope === 'workspace' && workspaceLoadFailures-- > 0) throw new Error('Workspace packages not ready');
    return { packages: [], entries: [] } as never;
  });
  vi.spyOn(mcp, 'loadMcpPlugins').mockResolvedValue({ plugins: [] } as never);
  vi.spyOn(web, 'createWebCompositions').mockReturnValue({
    publicKey: () => 'contained-test-host',
    shellTrust() {},
    attestHost() {},
    prepare: async () => true,
    publishShell() {},
    publish() {},
    publishNative() {},
    get() {},
    getNative() {},
    remove() {},
    removeNative() {},
    ...hooks.compositions,
    close: async () => undefined,
  } as never);
  const remote = vi
    .spyOn(remotes, 'acquireRemoteRuntime')
    .mockImplementation(() =>
      Effect.acquireRelease(
        Effect.succeed({ remote: {}, close: async () => undefined, ...hooks.remote } as remotes.RemoteRuntime),
        (runtime) => Effect.promise(() => runtime.close()),
      ),
    );
  const pushCredentials = vi.spyOn(nativePush, 'loadNativePushCredentials').mockResolvedValue({} as never);
  vi.spyOn(liveActivityPush, 'subscribeLiveActivityPush').mockReturnValue({ enrolled: vi.fn(), stop: vi.fn() });
  const pushSubscription = vi.spyOn(nativePush, 'subscribeNativePush').mockReturnValue(() => undefined);
  // The launch session's harness context: the composition root reads only these fields before the host.
  vi.spyOn(harnessContexts, 'buildHarnessContext').mockImplementation(
    async (options, _telemetry, initialProfile) =>
      ({
        options,
        environment: { ...options.environment },
        selectedLayers: [],
        profile: initialProfile?.definition?.name,
        initialProfileOutcome: initialProfile?.outcome,
        cleanup: vi.fn(async () => undefined),
      }) as never,
  );
  const bundler = vi.spyOn(bundlers, 'createBundlerService');
  const backgroundSync = vi.spyOn(backgroundSyncs, 'createBackgroundSync');
  let hub: hubs.HeadlessHub | undefined;
  let serveScope: MockInstance<hubs.HeadlessHub['serveScope']> | undefined;
  /** Host options captured before the controlled host starts, or before the default create gate. */
  const sessionHostOptions: HeadlessSessionHostOptions[] = [];
  const resolveHost: (() => void)[] = [];
  const hostReady = [1, 2].map(
    () =>
      new Promise<void>((resolve) => {
        resolveHost.push(resolve);
      }),
  );
  const captureHost = (options: HeadlessSessionHostOptions) => {
    sessionHostOptions.push(options);
    resolveHost[sessionHostOptions.length - 1]?.();
  };
  let releaseCreate!: () => void;
  const createGate = new Promise<void>((resolve) => {
    releaseCreate = resolve;
  });
  if (hooks.liveHost) {
    const hosts = new Map<string, HeadlessSessionHost>();
    vi.spyOn(sessionManagers, 'createHeadlessSessionManager').mockReturnValue({
      create: async (hostOptions: HeadlessSessionHostOptions) => {
        captureHost(hostOptions);
        const host = await hooks.liveHost!(hostOptions);
        host.runtime.bindMetadataWriter ??= vi.fn();
        hosts.set(hostOptions.sessionId, host);
        return host;
      },
      get: (id: string) => hosts.get(id),
      sessions: () => [...hosts.values()],
      closeSession: async (id: string, options?: Parameters<HeadlessSessionHost['dispose']>[0]) => {
        const host = hosts.get(id);
        hosts.delete(id);
        await host?.dispose(options);
      },
      close: async () => undefined,
    });
  }
  const originalHub = hubs.createHeadlessHub;
  vi.spyOn(hubs, 'createHeadlessHub').mockImplementation((options) => {
    hub = originalHub(options);
    hooks.onHub?.(options);
    serveScope = vi.spyOn(hub, 'serveScope');
    vi.spyOn(hub, 'refreshSessionCompositions');
    if (!hooks.liveHost) {
      vi.spyOn(hub, 'create').mockImplementation(async (hostOptions) => {
        captureHost(hostOptions);
        await createGate;
        throw new Error('launch session not started in this test');
      });
    }
    return hub;
  });
  let resolveListening!: () => void;
  const listeningReady = new Promise<void>((resolve) => {
    resolveListening = resolve;
  });
  const listening = vi.spyOn(servers, 'serveHeadlessServer').mockImplementation(async () => {
    await hooks.listen?.();
    resolveListening();
    return { url: 'http://localhost', close: async () => undefined } as never;
  });
  const running = runServerRuntime(
    { noSession: true, tokenFile, launchArgs: [], sessionName: 'initial', webPort: 0, ...serve },
    {
      cwd: root,
      parentIpc: process,
      environment: { HOME: homeDirectory, PI_CODING_AGENT_DIR: piDirectory, PO_AUTO_SYNC: '0', ...hooks.environment },
      signal: controller.signal,
      notice: hooks.notice ?? (() => undefined),
      resolveHarnessOptions: ({ cwd: from, environment, args }) =>
        ({
          repoRoot: from ?? root,
          cwd: from ?? root,
          environment,
          launch: {},
          preset: 'minimal',
          domains: [],
          pluginDirectories: [],
          additionalDirectories: [],
          agents: false,
          mcp: false,
          homeDirectory,
          profile: args.includes('--profile') ? args[args.indexOf('--profile') + 1] : undefined,
        }) as never,
    },
  );
  const settled = running.then(
    () => undefined,
    (error: unknown) => error,
  );
  return {
    root,
    listening,
    async waitForListening() {
      // Observe readiness or the actual failure within the existing system-test deadline.
      await Promise.race([
        listeningReady,
        running.then(() => {
          throw new Error('Server exited before listening');
        }),
      ]);
      expect(listening).toHaveBeenCalledOnce();
    },
    logSinkStart,
    remote,
    pushCredentials,
    pushSubscription,
    bundler,
    backgroundSync,
    sessions: () => sessions,
    hub: () => hub!,
    sessionHostOptions,
    async waitForHosts(count: 1 | 2 = 1) {
      await Promise.race([
        hostReady[count - 1]!,
        running.then(() => {
          throw new Error('Server exited before creating session hosts');
        }),
      ]);
      expect(sessionHostOptions).toHaveLength(count);
    },
    releaseCreate: () => releaseCreate(),
    globalServe: () => serveScope!.mock.calls.map(([context]) => context).find((context) => context?.scope === 'host'),
    serverOptions: () => listening.mock.calls[0]![0],
    settled,
    abort: () => controller.abort(),
    async stop(expectedFailure?: Error | string) {
      releaseCreate();
      controller.abort();
      try {
        await running;
      } catch (error) {
        const expected =
          typeof expectedFailure === 'string'
            ? error instanceof Error && error.message === expectedFailure
            : error === expectedFailure && expectedFailure !== undefined;
        if (!expected) throw error instanceof Error ? error : new Error('Server runtime failed', { cause: error });
      } finally {
        if (!hooks.root) fs.rmSync(root, { recursive: true, force: true });
      }
    },
  };
}

describe('Safe Mode', () => {
  it.each([true, undefined])('applies to this launch only and leaves presets alone (safeMode=%s)', async (safeMode) => {
    const notices: string[] = [];
    const run = await startRuntime(safeMode === undefined ? {} : { safeMode }, {
      notice: (message) => notices.push(message),
    });
    try {
      await run.waitForListening();
      expect(vi.mocked(bundlers.createBundlerService)).toHaveBeenCalledWith(
        expect.objectContaining({ safeMode: safeMode === true }),
      );
      expect(notices.some((message) => message.startsWith('Safe Mode:'))).toBe(safeMode === true);
      const home = globalPoConfigDirectory(path.join(run.root, 'home'), undefined, cliHost.path);
      expect(fs.readFileSync(path.join(home, 'presets.yaml'), 'utf8')).toBe(
        'defaultPreset: minimal\nlayers: {}\npreset:\n  minimal: []\n',
      );
    } finally {
      await run.stop();
    }
  });
});

describe('server startup telemetry', () => {
  it('reports every startup stage in order, with HTTP listen last', async () => {
    const stages: Record<string, unknown>[] = [];
    let beforeListen: unknown[] = [];
    const run = await startRuntime(
      {},
      {
        recordEvent: (name, attributes) => {
          if (name === 'po_server.startup_stage') stages.push(attributes!);
        },
        listen: async () => {
          beforeListen = stages.map(({ stage }) => stage);
        },
      },
    );
    try {
      await run.waitForListening();
      const expected = [
        'host_runtime_ready',
        'publications_ready',
        'host_packages_loaded',
        'host_scope_served',
        'host_mounts_published',
        'workspaces_registered',
        'services_ready',
        'http_listening',
      ];
      await vi.waitFor(() => expect(stages.map(({ stage }) => stage)).toEqual(expected));
      expect(beforeListen).toEqual(expected.slice(0, -1));
      expect(stages.map(({ sequence }) => sequence)).toEqual(expected.map((_, index) => index + 1));
      expect(new Set(stages.map((stage) => stage.host_run_id)).size).toBe(1);
    } finally {
      await run.stop();
    }
  });

  it('does not report HTTP listen when the listener fails', async () => {
    const stages: unknown[] = [];
    const failure = new Error('port in use');
    const run = await startRuntime(
      {},
      {
        recordEvent: (name, attributes) => {
          if (name === 'po_server.startup_stage') stages.push(attributes!.stage);
        },
        listen: async () => {
          throw failure;
        },
      },
    );
    try {
      expect(await run.settled).toBe(failure);
      expect(stages.at(-1)).toBe('services_ready');
    } finally {
      await run.stop(failure);
    }
  });

  it('samples live and dormant session totals from the running registries', async () => {
    const monitor = vi.spyOn(runtimeResources, 'monitorRuntimeResources');
    const run = await startRuntime(
      {},
      {
        liveHost: async () => {
          throw new Error('no session starts in this test');
        },
        prepare: async (root, _directory, seed) => {
          for (const sessionId of ['saved-1', 'saved-2'])
            seed.push({
              sessionId,
              workspaceId: 'w',
              cwd: root,
              name: sessionId,
              createdAt: new Date().toISOString(),
            });
        },
      },
    );
    try {
      await run.waitForListening();
      const { counts } = monitor.mock.calls[0]![0];
      expect(counts()).toMatchObject({ sessions: 0, live_sessions: 0, dormant_sessions: 2 });
      const manager = vi.mocked(sessionManagers.createHeadlessSessionManager).mock.results[0]!.value;
      const live = vi.spyOn(manager, 'sessions').mockReturnValue([{ runtime: { sessionId: 'saved-1' } }] as never);
      expect(counts()).toMatchObject({ sessions: 1, live_sessions: 1, dormant_sessions: 1 });
      live.mockRestore();
    } finally {
      await run.stop();
    }
  });

  // One host mount at start, then only the admitted workspace's own mount.
  it.each([1, 5, 20])('publishes one mount for each of %i admitted workspaces', async (admitted) => {
    // A watcher that notices the new folders adds its own refresh passes; count only what admission publishes.
    vi.spyOn(watchers, 'createWatcherService').mockReturnValue({ add() {}, remove() {}, close() {} } as never);
    vi.spyOn(backgroundSyncs, 'syncedBuildKeys').mockResolvedValue({ webKey: 'web', nativeKey: undefined });
    vi.spyOn(webBuilds, 'readGlobalWebBuildRecord').mockResolvedValue({ key: 'web', plugins: [] } as never);
    const passes: Record<string, unknown>[] = [];
    const served = new Set<string>();
    const run = await startRuntime(
      {},
      {
        recordEvent: (name, attributes) => {
          if (name === 'po_server.mount_publish') passes.push(attributes!);
        },
        compositions: {
          publish: (mount) => {
            const changed = !served.has(JSON.stringify(mount));
            served.add(JSON.stringify(mount));
            return { composition: { scope: mount }, changed } as never;
          },
        },
      },
    );
    try {
      await run.waitForListening();
      for (let index = 0; index < admitted; index += 1) {
        const root = path.join(run.root, `workspace-${String(index)}`);
        fs.mkdirSync(path.join(root, '.git'), { recursive: true });
        await run.hub().admitWorkspace({ root });
      }
      const total = (key: string) => passes.reduce((sum, pass) => sum + Number(pass[key]), 0);
      expect(passes.map(({ trigger }) => trigger)).toEqual(['refresh', ...Array(admitted).fill('admission')]);
      expect(total('mount_count')).toBe(1 + admitted);
      expect(total('published_count')).toBe(1 + admitted);
      expect(total('noop_count')).toBe(0);
      expect(total('failed_count')).toBe(0);
    } finally {
      await run.stop();
    }
  });

  it.each([1, 5, 20])('restores %i remembered workspaces within 2W + 1 mount publishes', async (remembered) => {
    vi.spyOn(watchers, 'createWatcherService').mockReturnValue({ add() {}, remove() {}, close() {} } as never);
    vi.spyOn(backgroundSyncs, 'syncedBuildKeys').mockResolvedValue({ webKey: 'web', nativeKey: 'native' });
    vi.spyOn(webBuilds, 'readGlobalWebBuildRecord').mockResolvedValue({ key: 'web', plugins: [] } as never);
    vi.spyOn(nativeBuilds, 'readGlobalNativeBuildRecord').mockResolvedValue({ key: 'native', plugins: [] } as never);
    const createBundler = bundlers.createBundlerService;
    /** The workspaces each host package check offered. */
    const checks: string[][] = [];
    const notices: string[] = [];
    const startupPlans = vi.fn();
    vi.spyOn(bundlers, 'createBundlerService').mockImplementation((...args) => {
      const service = createBundler(...args);
      return {
        ...service,
        startupPlugins: async (host, roots) => {
          startupPlans(roots);
          return service.startupPlugins(host, roots);
        },
        // Every workspace adds its own host package, so each one can move the host mount too.
        globalPackages: async (root) => {
          const name = path.basename(root);
          if (!name.startsWith('workspace-')) {
            checks.push([]);
            return [];
          }
          checks.at(-1)!.push(name);
          return [
            { name, packageRoot: path.join(root, 'ui'), server: false },
            { name: 'shared', packageRoot: path.join(root, 'shared'), server: false },
          ];
        },
      };
    });
    const passes: Record<string, unknown>[] = [];
    const published = new Set<string>();
    const run = await startRuntime(
      {},
      {
        notice: (message) => notices.push(message),
        prepare: async (root, directory) => {
          const registry = await createWorkspaceRegistryAsync({ directory });
          for (let index = 0; index < remembered; index += 1) {
            const id = `workspace-${String(index)}`;
            fs.mkdirSync(path.join(root, id, '.git'), { recursive: true });
            await registry.add({ id, root: path.join(root, id) });
          }
        },
        recordEvent: (name, attributes) => {
          if (name === 'po_server.mount_publish') passes.push(attributes!);
        },
        compositions: {
          publish: (mount) => {
            if (mount.scope === 'workspace') published.add(mount.workspaceId);
            return undefined as never;
          },
        },
      },
    );
    try {
      await run.waitForListening();
      await vi.waitFor(() => expect(published.size).toBe(remembered), { timeout: 20_000 });
      await vi.waitFor(() => expect(checks.at(-1)).toHaveLength(remembered));
      const offers = new Set(checks.filter((names) => names.length > 0).map((names) => names.join()));
      await vi.waitFor(() =>
        expect(passes.filter(({ trigger }) => trigger === 'host_owners')).toHaveLength(offers.size),
      );
      const count = (trigger: string) =>
        passes.filter((pass) => pass.trigger === trigger).reduce((sum, pass) => sum + Number(pass.mount_count), 0);
      expect(count('refresh')).toBe(1);
      expect(startupPlans).toHaveBeenCalledTimes(1);
      expect(startupPlans.mock.calls[0]![0]).toHaveLength(remembered);
      expect(notices.some((message) => message.includes("Host package 'shared'"))).toBe(false);
      expect(count('admission')).toBe(remembered);
      expect(count('host_owners')).toBeLessThanOrEqual(remembered);
      expect(passes.reduce((sum, pass) => sum + Number(pass.mount_count), 0)).toBeLessThanOrEqual(2 * remembered + 1);
    } finally {
      await run.stop();
    }
  });

  it('observes remembered workspace restoration interruption without an unhandled rejection on shutdown', async () => {
    vi.spyOn(watchers, 'createWatcherService').mockReturnValue({ add() {}, remove() {}, close() {} } as never);
    vi.spyOn(backgroundSyncs, 'syncedBuildKeys').mockResolvedValue({ webKey: 'web', nativeKey: 'native' });
    vi.spyOn(webBuilds, 'readGlobalWebBuildRecord').mockResolvedValue({ key: 'web', plugins: [] } as never);
    vi.spyOn(nativeBuilds, 'readGlobalNativeBuildRecord').mockResolvedValue({ key: 'native', plugins: [] } as never);
    let signalRestoreStarted!: () => void;
    const restoreStarted = new Promise<void>((resolve) => {
      signalRestoreStarted = resolve;
    });
    let releaseRestore!: () => void;
    const restoreGate = new Promise<void>((resolve) => {
      releaseRestore = resolve;
    });
    const resolveAdmission = workspaceAdmissions.resolveWorkspaceAdmission;
    vi.spyOn(workspaceAdmissions, 'resolveWorkspaceAdmission').mockImplementation(async (...args) => {
      if (args[2].workspaceId === 'workspace-0') {
        signalRestoreStarted();
        await restoreGate;
      }
      return resolveAdmission(...args);
    });
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    const notices: string[] = [];
    const run = await startRuntime(
      {},
      {
        notice: (message) => notices.push(message),
        prepare: async (root, directory) => {
          const registry = await createWorkspaceRegistryAsync({ directory });
          fs.mkdirSync(path.join(root, 'workspace-0', '.git'), { recursive: true });
          await registry.add({ id: 'workspace-0', root: path.join(root, 'workspace-0') });
        },
      },
    );
    try {
      await run.waitForListening();
      await restoreStarted;
      await run.stop();
      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandled).toEqual([]);
      expect(notices.some((message) => message.includes('crash recovery shutdown failed:'))).toBe(true);
    } finally {
      releaseRestore();
      process.off('unhandledRejection', onUnhandled);
    }
  });
});

describe('the contained server mode', () => {
  it('keeps the host database mounted during a bulk package update until idle restart', async () => {
    const create = reloadControllers.createScopeReloadController;
    let handlers!: reloadControllers.ScopeReloadHandlers;
    vi.spyOn(reloadControllers, 'createScopeReloadController').mockImplementation((options) => {
      const controller = create(options);
      return {
        ...controller,
        bind(next) {
          handlers = next;
          controller.bind(next);
        },
      };
    });
    const restarts = vi.spyOn(idleRestarts, 'createIdleRestart');
    const run = await startRuntime({});
    try {
      await run.waitForListening();
      const live = await run.hub().sessionParentScope(undefined);
      const database = '@agimon-ai/po-db';
      vi.spyOn(live, 'packageNames').mockReturnValue([database]);
      const bundler = run.bundler.mock.results[0]!.value;
      vi.spyOn(bundler, 'diffScope').mockResolvedValue({
        first: false,
        changed: ['database-v2', 'feedback-v2'],
        changedPackages: [database, '@agimon-ai/po-user-feedback'],
        superseded: ['database-v1', 'feedback-v1'],
        removed: [],
        reselected: [],
      });
      const install = vi.spyOn(run.hub(), 'installPackages');
      const remove = vi.spyOn(run.hub(), 'uninstallPackages');
      expect(await handlers.checkHostScope(handlers.globalRoot)).toEqual({ status: 'deferred' });
      expect(install).not.toHaveBeenCalled();
      expect(remove).not.toHaveBeenCalled();
      expect(restarts.mock.results[0]!.value.pending()).toBe(true);
    } finally {
      await run.stop();
    }
  });

  it.each(['directory', 'missing', 'file', 'nested'] as const)(
    'validates %s destination ownership before moving a session',
    async (kind) => {
      const run = await startRuntime({});
      const destination = { id: 'move-target', root: path.join(run.root, 'destination') };
      const sessionId = 'saved';
      const move = vi.spyOn(sessionHistory, 'moveSessionWorkspace').mockImplementation(async (options) => {
        await options.validateDestination(destination);
      });
      try {
        await run.waitForListening();
        if (kind === 'file') fs.writeFileSync(destination.root, 'not a directory');
        else if (kind !== 'missing') {
          fs.mkdirSync(path.join(destination.root, '.git'), { recursive: true });
          if (kind === 'nested') {
            destination.root = path.join(destination.root, 'child');
            fs.mkdirSync(destination.root);
          }
        }
        const moving = run.serverOptions().moveSession!(sessionId, destination.id);
        if (kind === 'directory') await expect(moving).resolves.toBeUndefined();
        else await expect(moving).rejects.toThrow('The destination workspace folder is unavailable.');
        expect(move).toHaveBeenCalledWith(expect.objectContaining({ hub: run.hub() }), sessionId, destination.id);
      } finally {
        await run.stop();
      }
    },
  );
  it.each(['named', 'default', 'none'] as const)(
    'resolves %s profile intent before constructing a contained session',
    async (intent) => {
      const run = await startRuntime({ contained: true, workspaceId: 'w1' });
      let release!: () => void;
      const discovered = new Promise<void>((resolve) => {
        release = resolve;
      });
      let published = false;
      const ready = vi.fn(async () => {
        await discovered;
        published = true;
      });
      const defaultProfile = vi.fn(async () => 'mailbox');
      try {
        await run.waitForListening();
        const scope = await run.hub().sessionParentScope(undefined);
        const sources = createProfileSources();
        sources.register('synthetic', {
          list: () =>
            published
              ? [
                  {
                    name: 'mailbox',
                    source: 'synthetic',
                    files: { 'profile.md': 'Title: Operator' },
                    env: { REGION: 'au' },
                  },
                ]
              : [],
          ready,
          defaultProfile,
        });
        await scope.bind(PROFILE_SOURCES_CONTRACT, sources);
        const opening = run
          .hub()
          .pluginRegistry.invoke(
            {
              mount: { scope: 'host' },
              service: CONTAINED_SESSIONS_SERVICE,
              method: 'createSession',
              input: {
                cwd: run.root,
                name: 'Profile launch',
                ...(intent === 'default' ? {} : { selection: { profile: intent === 'none' ? null : 'mailbox' } }),
              },
            },
            'client-to-server',
            { connectionId: 'host' },
          )
          .catch((error: unknown) => error);
        if (intent !== 'none') {
          await vi.waitFor(() => expect(ready).toHaveBeenCalled());
          expect(run.sessionHostOptions).toHaveLength(0);
        }
        release();
        await run.waitForHosts();
        const host = run.sessionHostOptions[0]!;
        expect(host.selection.profile).toBe(intent === 'none' ? undefined : 'mailbox');
        expect(host.selectionOverrides).toContain('profile');
        expect(sessionHistory.readResumeMetadata).not.toHaveBeenCalled();
        const calls = vi.mocked(harnessContexts.buildHarnessContext).mock.calls;
        const staged = calls.find(([, , initial]) => initial !== undefined)?.[2];
        expect(staged?.outcome.resolvedProfile).toBe(intent === 'none' ? undefined : 'mailbox');
        if (intent === 'none') {
          expect(ready).not.toHaveBeenCalled();
          expect(defaultProfile).not.toHaveBeenCalled();
        } else {
          expect(staged?.definition?.env).toEqual({ REGION: 'au' });
          expect(staged?.definition?.personaPrompt).toContain('Operator');
          expect(ready).toHaveBeenCalledTimes(1);
        }
        run.releaseCreate();
        expect(await opening).toMatchObject({ message: 'launch session not started in this test' });
      } finally {
        release();
        await run.stop();
      }
    },
    // A full runtime boot plus profile discovery outlasted the 30 s default on a loaded CI runner.
    90_000,
  );

  it('admits workspace-local artifacts for new sessions and keeps the legacy default on resume', async () => {
    const run = await startRuntime(
      { contained: true, workspaceId: 'w1' },
      {
        prepare: async (root) => {
          fs.mkdirSync(path.join(root, '.po'), { recursive: true });
          fs.writeFileSync(path.join(root, '.po', 'config.yaml'), 'artifacts:\n  parent: .po/tmp/artifacts\n');
        },
      },
    );
    try {
      await run.waitForListening();
      const open = (sessionId?: string) =>
        run
          .hub()
          .pluginRegistry.invoke(
            {
              mount: { scope: 'host' },
              service: CONTAINED_SESSIONS_SERVICE,
              method: 'createSession',
              input: { cwd: run.root, name: 'Artifacts test', ...(sessionId === undefined ? {} : { sessionId }) },
            },
            'client-to-server',
            { connectionId: 'host' },
          )
          .catch((error: unknown) => error);
      const fresh = open();
      const resume = open('saved-session');
      await run.waitForHosts(2);
      const legacyHost = run.sessionHostOptions.find((host) => host.sessionId === 'saved-session')!;
      const freshHost = run.sessionHostOptions.find((host) => host.sessionId !== 'saved-session')!;
      const expected = path.join(run.root, '.po/tmp/artifacts', freshHost.sessionId);
      expect(freshHost.artifactDirectory).toBe(expected);
      expect(freshHost.environment.PO_SESSION_ARTIFACT_DIR).toBe(expected);
      expect(legacyHost.artifactDirectory).toBeUndefined();
      expect(legacyHost.environment.PO_SESSION_ARTIFACT_DIR).toBeUndefined();
      run.releaseCreate();
      for (const result of await Promise.all([fresh, resume])) {
        expect(result).toMatchObject({ message: 'launch session not started in this test' });
      }
    } finally {
      await run.stop();
    }
  });

  const resumeCases = [
    'late',
    'replaced',
    'named',
    'requested',
    'none',
    'missing',
    'legacy',
    'pinned-name',
    'pinned-none',
  ] as const;
  it.each(resumeCases)('prepares resumed profile %s before staging environment and persona', async (scenario) => {
    const realBuildHarnessContext = harnessContexts.buildHarnessContext;
    const run = await startRuntime({ contained: true, workspaceId: 'w1' });
    vi.mocked(harnessContexts.buildHarnessContext).mockImplementation(realBuildHarnessContext);
    const requestedProfile = scenario === 'none' ? null : scenario === 'missing' ? 'missing' : 'saved';
    const saved =
      scenario === 'named'
        ? { preset: 'minimal', domains: [], profile: 'saved' }
        : { preset: 'minimal', domains: [], ...(scenario === 'legacy' ? {} : { requestedProfile }) };
    vi.mocked(sessionHistory.readResumeMetadata).mockResolvedValue({ selection: saved, origin: {} });
    const defaultProfile = vi.fn(async () => 'other');
    try {
      await run.waitForListening();
      const scope = await run.hub().sessionParentScope(undefined);
      const sources = createProfileSources();
      const register = () =>
        sources.register('synthetic', {
          list: () =>
            ['saved', 'other'].map((name) => ({
              name,
              source: 'synthetic',
              files: { 'profile.md': `Title: ${name} persona` },
              env: { REGION: name },
            })),
          defaultProfile,
        });
      const stalled = createProfileSources();
      const ready = vi.fn(() => new Promise<void>(() => undefined));
      if (scenario === 'replaced') stalled.register('old', { list: () => [], ready });
      if (scenario !== 'late') register();
      const initial = scenario === 'replaced' ? stalled : sources;
      const withdraw = await scope.bind(PROFILE_SOURCES_CONTRACT, initial);
      const listed = vi.spyOn(initial, 'list');
      const pinned = scenario === 'pinned-name' || scenario === 'pinned-none';
      const opening = run
        .hub()
        .pluginRegistry.invoke(
          {
            mount: { scope: 'host' },
            service: CONTAINED_SESSIONS_SERVICE,
            method: 'createSession',
            input: {
              cwd: run.root,
              name: 'Resumed profile',
              sessionId: 'saved-session',
              ...(pinned ? { selection: { profile: scenario === 'pinned-none' ? null : 'other' } } : {}),
            },
          },
          'client-to-server',
          { connectionId: 'host' },
        )
        .catch((error: unknown) => error);
      if (scenario === 'late') {
        await vi.waitFor(() => expect(listed).toHaveBeenCalled());
        register();
      } else if (scenario === 'replaced') {
        await vi.waitFor(() => expect(ready).toHaveBeenCalled());
        await withdraw();
        await scope.bind(PROFILE_SOURCES_CONTRACT, sources);
      }
      if (scenario === 'missing') {
        expect(await opening).toMatchObject({ name: 'ProfileRestoreError', code: 'timeout' });
        expect(run.sessionHostOptions).toHaveLength(0);
        expect(vi.mocked(harnessContexts.buildHarnessContext).mock.calls.some(([, , initial]) => initial)).toBe(false);
        expect(defaultProfile).not.toHaveBeenCalled();
        return;
      }
      await Promise.race([
        opening.then((error) => {
          throw error instanceof Error
            ? error
            : new Error('Session opening ended before host creation', { cause: error });
        }),
        run.waitForHosts(),
      ]);
      const host = run.sessionHostOptions[0]!;
      const selected =
        scenario === 'none' || scenario === 'pinned-none'
          ? undefined
          : scenario === 'legacy' || scenario === 'pinned-name'
            ? 'other'
            : 'saved';
      expect(host.resume).toBe(true);
      expect(host.selection.profile).toBe(selected);
      expect(host.environment.REGION).toBe(selected);
      expect(host.environment.PO_PROFILE).toBe(selected);
      if (selected === undefined) expect(host.environment.PO_PERSONA_FILE).toBeUndefined();
      else expect(fs.readFileSync(host.environment.PO_PERSONA_FILE!, 'utf8')).toContain(`${selected} persona`);
      const staged = vi
        .mocked(harnessContexts.buildHarnessContext)
        .mock.calls.find(([, , initial]) => initial !== undefined)?.[2];
      expect(staged?.outcome.warning).toBeUndefined();
      expect(staged?.outcome.required).toBe(selected === 'saved' ? true : undefined);
      expect(host.requestedProfile).toBe(scenario === 'legacy' ? undefined : (selected ?? null));
      if (pinned) expect(sessionHistory.readResumeMetadata).not.toHaveBeenCalled();
      else
        expect(sessionHistory.readResumeMetadata).toHaveBeenCalledExactlyOnceWith(
          expect.anything(),
          'saved-session',
          expect.anything(),
        );
      if (scenario === 'legacy') expect(defaultProfile).toHaveBeenCalledOnce();
      else expect(defaultProfile).not.toHaveBeenCalled();
      run.releaseCreate();
      expect(await opening).toMatchObject({ message: 'launch session not started in this test' });
    } finally {
      await run.stop();
    }
  });

  it('does not restore a saved profile for a reserved child creation', async () => {
    let hubOptions!: hubs.HeadlessHubOptions;
    const run = await startRuntime(
      { contained: true, workspaceId: 'w1' },
      {
        onHub: (options) => {
          hubOptions = options;
        },
      },
    );
    try {
      await run.waitForListening();
      const cockpit = await vi.mocked(servers.serveHeadlessServer).mock.results[0]!.value;
      const prepare = vi.fn(async () => ({ sessionId: 'reserved-child', cwd: run.root }));
      Object.assign(cockpit, { sessionReservations: { prepare } });
      const opening = hubOptions.createSession!({
        cwd: run.root,
        name: 'Reserved',
        parentSessionId: 'parent',
        reservationId: 'reservation',
      }).catch((error: unknown) => error);
      await Promise.race([
        opening.then((error) => {
          throw error instanceof Error
            ? error
            : new Error('Session opening ended before host creation', { cause: error });
        }),
        run.waitForHosts(),
      ]);
      expect(prepare).toHaveBeenCalledWith('reservation', 'parent', run.root);
      expect(run.sessionHostOptions[0]).toMatchObject({ sessionId: 'reserved-child', initialAgentLocked: true });
      expect(run.sessionHostOptions[0]!.resume).toBeUndefined();
      expect(sessionHistory.readResumeMetadata).not.toHaveBeenCalled();
      run.releaseCreate();
      expect(await opening).toMatchObject({ message: 'launch session not started in this test' });
    } finally {
      await run.stop();
    }
  });

  it('waits for startup without imposing a one-second performance requirement', async () => {
    vi.spyOn(electrons, 'createElectronBinding').mockImplementationOnce(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1_100));
      return undefined;
    });
    const run = await startRuntime({ contained: true, workspaceId: 'w1' });
    try {
      await run.waitForListening();
    } finally {
      await run.stop();
    }
  });

  it('reports startup failure instead of waiting for a listener that cannot start', async () => {
    const failure = new Error('startup failed');
    vi.spyOn(electrons, 'createElectronBinding').mockRejectedValueOnce(failure);
    const run = await startRuntime({ contained: true, workspaceId: 'w1' });
    try {
      await expect(run.waitForListening()).rejects.toBe(failure);
    } finally {
      await run.stop(failure);
    }
  });

  it('binds the sandbox identity and serves no public route, remote access or native push', async () => {
    const run = await startRuntime({ contained: true, workspaceId: 'w1', host: '0.0.0.0' });
    try {
      await run.waitForListening();
      const scope = await run.hub().sessionParentScope(undefined);
      expect(scope.resolve(PO_SANDBOX_IDENTITY_CONTRACT)).toEqual({ contained: true, workspaceId: 'w1' });

      expect(run.remote).not.toHaveBeenCalled();
      expect(run.pushCredentials).not.toHaveBeenCalled();
      expect(run.pushSubscription).not.toHaveBeenCalled();
      expect(scope.resolve(serverPlugins.PO_REMOTE_GATEWAY_CONTRACT)).toBeUndefined();
      expect(run.serverOptions()).toMatchObject({
        host: '0.0.0.0',
        publicRoutes: false,
        webSocketMaxPayload: MAX_PAYLOAD,
      });
      // The read-only runtime is named by the flag, never by PO_DISTRIBUTION.
      expect(run.bundler.mock.calls[0]![0].immutableRoot).toEqual(expect.any(String));
      expect(run.backgroundSync.mock.calls[0]![0]).toMatchObject({ skipArtifactBuilds: true });
    } finally {
      await run.stop();
    }
  });

  it('keeps the host workspace id for its folder and offers its host the session methods', async () => {
    const createSession = (hub: hubs.HeadlessHub) =>
      hub.pluginRegistry.invoke(
        { mount: { scope: 'host' }, service: CONTAINED_SESSIONS_SERVICE, method: 'createSession', input: {} },
        'client-to-server',
        { connectionId: 'host' },
      );
    const contained = await startRuntime({ contained: true, workspaceId: 'w1' });
    try {
      await contained.waitForListening();
      await vi.waitFor(() =>
        expect(contained.hub().workspaces()).toContainEqual(
          expect.objectContaining({ id: 'w1', root: contained.root, available: true }),
        ),
      );
      // Mounted: a malformed request is refused by its schema, not as an unknown method.
      await expect(createSession(contained.hub())).rejects.toThrow('Invalid input');
    } finally {
      await contained.stop();
    }
  });

  it.each([undefined, 'interactive', 'unattended'] as const)(
    'passes host interaction %s through runtime session preparation',
    async (interaction) => {
      const run = await startRuntime({ contained: true, workspaceId: 'w1' });
      try {
        await run.waitForListening();
        const opening = run
          .hub()
          .pluginRegistry.invoke(
            {
              mount: { scope: 'host' },
              service: CONTAINED_SESSIONS_SERVICE,
              method: 'createSession',
              input: {
                cwd: run.root,
                name: 'Trusted',
                sessionProvenance: 'opaque',
                ...(interaction === undefined ? {} : { interaction }),
              },
            },
            'client-to-server',
            { connectionId: 'host' },
          )
          .catch((error: unknown) => error);
        await run.waitForHosts();
        expect(run.sessionHostOptions[0]).toMatchObject({ sessionProvenance: 'opaque' });
        expect(run.sessionHostOptions[0]?.interaction).toBe(interaction);
        expect(Object.hasOwn(run.sessionHostOptions[0]!, 'interaction')).toBe(interaction !== undefined);
        run.releaseCreate();
        expect(await opening).toMatchObject({ message: 'launch session not started in this test' });
      } finally {
        await run.stop();
      }
    },
  );

  it.each([false, true])(
    'configures explicit selection and host callbacks for a session (resume: %s)',
    async (resume) => {
      const run = await startRuntime({ contained: true, workspaceId: 'w1' });
      try {
        await run.waitForListening();
        const opening = run
          .hub()
          .pluginRegistry.invoke(
            {
              mount: { scope: 'host' },
              service: CONTAINED_SESSIONS_SERVICE,
              method: 'createSession',
              input: {
                cwd: run.root,
                name: 'Configured',
                ...(resume ? { sessionId: 'saved-session' } : {}),
                selection: { preset: 'minimal', domains: [], profile: null, modes: ['quiet'] },
                tools: ['read'],
                model: 'provider/model',
                thinking: 'high',
                appendSystemPrompt: 'Local instructions',
              },
            },
            'client-to-server',
            { connectionId: 'host' },
          )
          .catch((error: unknown) => error);
        await run.waitForHosts();
        const host = run.sessionHostOptions[0]!;
        expect(host).toMatchObject({
          allowedTools: ['read'],
          selection: { preset: 'minimal', domains: [], state: { mode: ['quiet'] } },
          selectionOverrides: ['preset', 'domains', 'profile'],
        });
        expect(host.resume).toBe(resume ? true : undefined);
        if (resume) expect(host.sessionId).toBe('saved-session');
        expect(sessionHistory.readResumeMetadata).not.toHaveBeenCalled();
        expect(Object.isFrozen(host.environment)).toBe(true);
        expect(await host.inheritedSelection!()).toEqual({ preset: 'minimal', domains: [], profile: undefined });
        expect(await host.resolveSelection!({ ...host.selection, activeLayers: ['stale'] })).toMatchObject({
          preset: 'minimal',
          activeLayers: [],
        });
        expect(host.providerOverrides!(host.selection)).toEqual([]);
        const args = vi.mocked(harnessContexts.buildHarnessContext).mock.calls.at(-1)![0];
        expect(args.environment).not.toBe(host.environment);
        run.releaseCreate();
        expect(await opening).toMatchObject({ message: 'launch session not started in this test' });
      } finally {
        await run.stop();
      }
    },
  );

  it('allocates independent working folders in one general workspace and cleans up failed creates', async () => {
    const run = await startRuntime({});
    try {
      await run.waitForListening();
      const create = run.serverOptions().createGeneralSession!;
      const first = create({
        name: '  Personal  ',
        selection: { profile: null },
        sessionProvenance: 'test',
        model: 'p/m',
        startedBy: { issuer: 'i', subject: 'person' },
      }).catch((error: unknown) => error);
      const second = create({ name: '  ' }).catch((error: unknown) => error);
      await run.waitForHosts(2);
      const [one, two] = run.sessionHostOptions;
      expect(one!.workspaceId).toBe(two!.workspaceId);
      expect(one!.cwd).not.toBe(two!.cwd);
      const personal = run.sessionHostOptions.find((host) => host.sessionName === 'Personal');
      expect(personal!.startedBy).toEqual({ issuer: 'i', subject: 'person' });
      expect(run.sessionHostOptions.find((host) => host !== personal)!.startedBy).toBeUndefined();
      expect(run.sessionHostOptions.map((host) => host.sessionName).sort()).toEqual(['New session', 'Personal']);
      for (const host of run.sessionHostOptions) expect(fs.existsSync(host.cwd!)).toBe(true);
      run.releaseCreate();
      for (const result of await Promise.all([first, second])) {
        expect(result).toMatchObject({ message: 'launch session not started in this test' });
      }
      for (const host of run.sessionHostOptions) expect(fs.existsSync(host.cwd!)).toBe(false);
      expect(
        run
          .hub()
          .workspaces()
          .filter((workspace) => workspace.kind === 'session'),
      ).toHaveLength(1);
    } finally {
      await run.stop();
    }
  });

  it('puts a session created without a workspace in the Default workspace', async () => {
    const run = await startRuntime({});
    try {
      await run.waitForListening();
      const created = run.serverOptions().createGeneralSession!({}).catch((error: unknown) => error);
      await run.waitForHosts();
      const defaultWorkspace = run
        .hub()
        .workspaces()
        .find((workspace) => workspace.name === DEFAULT_WORKSPACE_NAME);
      expect(defaultWorkspace).toMatchObject({ kind: 'session', name: 'Default' });
      expect(run.sessionHostOptions[0]!.workspaceId).toBe(defaultWorkspace!.id);
      run.releaseCreate();
      expect(await created).toMatchObject({ message: 'launch session not started in this test' });
    } finally {
      await run.stop();
    }
  });

  it('clamps a trusted child claiming interactive to its unattended parent before preparation', async () => {
    const run = await startRuntime({ contained: true, workspaceId: 'w1' });
    try {
      await run.waitForListening();
      const original = run.hub().session.bind(run.hub());
      vi.spyOn(run.hub(), 'session').mockImplementation((id) =>
        id === 'parent' ? ({ id, workspaceId: 'w1', interaction: 'unattended' } as never) : original(id),
      );
      const opening = run
        .hub()
        .pluginRegistry.invoke(
          {
            mount: { scope: 'host' },
            service: CONTAINED_SESSIONS_SERVICE,
            method: 'createSession',
            input: { cwd: run.root, name: 'Child', parentSessionId: 'parent', interaction: 'interactive' },
          },
          'client-to-server',
          { connectionId: 'host' },
        )
        .catch((error: unknown) => error);
      await run.waitForHosts();
      expect(run.sessionHostOptions[0]).toMatchObject({ parentSessionId: 'parent', interaction: 'unattended' });
      run.releaseCreate();
      expect(await opening).toMatchObject({ message: 'launch session not started in this test' });
    } finally {
      await run.stop();
    }
  });

  it.each([
    ['a known parent', { issuer: 'i', subject: 'parent' }, { issuer: 'i', subject: 'parent' }],
    ['a known unattributed parent', undefined, undefined],
    ['a parent on the host', null, { issuer: 'i', subject: 'host' }],
  ] as const)('records the starter of %s for a child', async (_case, parentStarter, expected) => {
    const run = await startRuntime({ contained: true, workspaceId: 'w1' });
    try {
      await run.waitForListening();
      const original = run.hub().session.bind(run.hub());
      vi.spyOn(run.hub(), 'session').mockImplementation((id) =>
        id === 'parent' && parentStarter !== null
          ? ({ id, workspaceId: 'w1', ...(parentStarter ? { startedBy: parentStarter } : {}) } as never)
          : original(id),
      );
      const opening = run
        .hub()
        .pluginRegistry.invoke(
          {
            mount: { scope: 'host' },
            service: CONTAINED_SESSIONS_SERVICE,
            method: 'createSession',
            input: {
              cwd: run.root,
              name: 'Child',
              parentSessionId: 'parent',
              startedBy: { issuer: 'i', subject: 'host' },
            },
          },
          'client-to-server',
          { connectionId: 'host' },
        )
        .catch((error: unknown) => error);
      await run.waitForHosts();
      expect(run.sessionHostOptions[0]!.startedBy).toEqual(expected);
      run.releaseCreate();
      expect(await opening).toMatchObject({ message: 'launch session not started in this test' });
    } finally {
      await run.stop();
    }
  });
  it('offers no contained session methods on a host server', async () => {
    const createSession = (hub: hubs.HeadlessHub) =>
      hub.pluginRegistry.invoke(
        { mount: { scope: 'host' }, service: CONTAINED_SESSIONS_SERVICE, method: 'createSession', input: {} },
        'client-to-server',
        { connectionId: 'host' },
      );
    const host = await startRuntime({});
    try {
      await host.waitForListening();
      await expect(createSession(host.hub())).rejects.toThrow('not mounted');
    } finally {
      await host.stop();
    }
  });

  it('leaves a host server as it was: no identity, remote access and push on, every default kept', async () => {
    const run = await startRuntime({});
    try {
      await run.waitForListening();
      const scope = await run.hub().sessionParentScope(undefined);
      expect(scope.resolve(PO_SANDBOX_IDENTITY_CONTRACT)).toBeUndefined();

      expect(run.remote).toHaveBeenCalledOnce();
      expect(run.pushSubscription).toHaveBeenCalledOnce();
      expect(scope.resolve(serverPlugins.PO_REMOTE_GATEWAY_CONTRACT)).toBeDefined();
      const options = run.serverOptions();
      for (const key of ['host', 'publicRoutes', 'webSocketMaxPayload']) expect(options).not.toHaveProperty(key);
      expect(run.bundler.mock.calls[0]![0]).not.toHaveProperty('immutableRoot');
      expect(run.backgroundSync.mock.calls[0]![0]).not.toHaveProperty('skipArtifactBuilds');
    } finally {
      await run.stop();
    }
  });

  it('lends one disabled Effect pipeline to the server and harness without draining it from either borrower', async () => {
    const run = await startRuntime(
      {},
      { environment: { PO_TELEMETRY_BACKEND: 'effect', OTEL_SDK_DISABLED: '1', PO_SANDBOX_NO_LOGSINK: '1' } },
    );
    try {
      await run.waitForListening();
      const server = vi.mocked(serverLogs.createServerTelemetry);
      const harness = vi.mocked(harnessLogs.createHarnessTelemetry);
      const host = server.mock.calls[0]?.[0]?.host;
      expect(host).toBeDefined();
      expect(harness.mock.calls[0]?.[0]?.host).toBe(host);
      expect(run.logSinkStart).not.toHaveBeenCalled();
      const borrower = harness.mock.results[0]!.value;
      const flush = vi.spyOn(borrower, 'flush');
      const shutdown = vi.spyOn(borrower, 'shutdown');
      await run.stop();
      expect(flush).not.toHaveBeenCalled();
      expect(shutdown).toHaveBeenCalledOnce();
    } finally {
      await run.stop();
    }
  });

  it('loads an immutable install in place without switching a host to contained mode', async () => {
    const release = '/opt/po-selfhost/releases/po-test';
    vi.spyOn(entries, 'poPackageRoot').mockReturnValueOnce(path.join(release, 'node_modules', '@agimon-ai', 'po-cli'));
    const run = await startRuntime({}, { environment: { PO_IMMUTABLE_INSTALL: '1' } });
    try {
      await run.waitForListening();
      expect(run.bundler.mock.calls[0]![0].immutableRoot).toBe(release);
      expect(run.remote).toHaveBeenCalledOnce();
      expect(run.backgroundSync.mock.calls[0]![0]).not.toHaveProperty('skipArtifactBuilds');
    } finally {
      await run.stop();
    }
  });
  it('refreshes the host gateway default without losing nested model IDs or retaining stale thinking levels', async () => {
    const agent = fs.mkdtempSync(path.join(os.tmpdir(), 'gateway-agent-'));
    try {
      const settings = vi.fn<Parameters<typeof createHostModelGateway>[1]>();
      const gateway = await createHostModelGateway(agent, settings);
      settings.mockResolvedValue({ default: 'bridge/vendor/model', thinking: 'high' });
      await expect(gateway.defaultModel()).resolves.toStrictEqual({
        provider: 'bridge',
        id: 'vendor/model',
        thinkingLevel: 'high',
      });
      settings.mockResolvedValue({ default: 'local/small' });
      await expect(gateway.defaultModel()).resolves.toStrictEqual({ provider: 'local', id: 'small' });
      for (const invalid of [{}, { default: 'small' }, { default: '/small' }]) {
        settings.mockResolvedValue(invalid);
        await expect(gateway.defaultModel()).resolves.toBeUndefined();
      }
    } finally {
      fs.rmSync(agent, { recursive: true, force: true });
    }
  });

  it('binds the model gateway stand-in through modelDependencies only when contained', async () => {
    const gatewayCall = (hub: hubs.HeadlessHub, method: string, input: unknown) =>
      hub.pluginRegistry.invoke(
        { mount: { scope: 'host' }, service: MODEL_GATEWAY_SERVICE, method, input },
        'client-to-server',
        { connectionId: 'host' },
      );
    const contained = await startRuntime({ contained: true, workspaceId: 'w1', noSession: false });
    try {
      await contained.waitForHosts();
      const [options] = contained.sessionHostOptions;
      expect(options!.modelDependencies).toEqual(expect.any(Function));
      // The contained hub carries the gateway's global channel and methods.
      expect(contained.hub().channelTypes()).toContain(MODEL_GATEWAY_FRAME_TYPE);
      // The bound dependencies wait for the host's catalogue, then answer from the stand-in.
      const dependencies = options!.modelDependencies!(options!);
      await expect(gatewayCall(contained.hub(), 'attach', {})).resolves.toEqual({ ok: true, requestChunks: 1 });
      await gatewayCall(contained.hub(), 'setCatalog', {
        revision: 1,
        models: [
          {
            id: 'm1',
            name: 'M1',
            api: 'openai-responses',
            provider: 'test',
            baseUrl: '',
            reasoning: false,
            input: ['text'],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 1000,
            maxTokens: 100,
          },
        ],
        available: ['test/m1'],
        providers: [{ id: 'test', name: 'Test', configured: true, subscription: false, oauth: false }],
        limits: { maxRequestBytes: 1000, maxConcurrentStreams: 1 },
      });
      const { modelRuntime } = await dependencies;
      expect(modelRuntime.getAvailableSnapshot().map(({ id }) => id)).toEqual(['m1']);
      await expect(modelRuntime.setRuntimeApiKey('test', 'key')).rejects.toThrow('Credentials stay on the host');
      contained.releaseCreate();
      expect(await contained.settled).toMatchObject({ message: 'launch session not started in this test' });
    } finally {
      await contained.stop('launch session not started in this test');
      vi.restoreAllMocks();
    }

    const host = await startRuntime(
      { noSession: false },
      {
        liveHost: async (options) =>
          ({
            runtime: {
              sessionId: options.sessionId,
              exited: new Promise(() => undefined),
              customSnapshot: async () => ({ available: false }),
              readResumeStatistics: async () => ({ messageCount: 0 }),
              session: { snapshot: async () => ({ groups: [] }) },
              runAtToolBoundary: async (operation: () => Promise<unknown>) => operation(),
              readState: async () => ({ isStreaming: false, isCompacting: false }),
            },
            preparePackages: vi.fn(),
            activatePackages: vi.fn(),
            reloadPackages: vi.fn(),
            canDispatch: () => true,
            onPresentationFrame: () => () => {},
            dispose: vi.fn(),
          }) as unknown as HeadlessSessionHost,
      },
    );
    try {
      await host.waitForListening();
      expect(host.sessionHostOptions).toHaveLength(0);
      const options = host.serverOptions();
      const [saved] = options.dormantSessions!();
      await options.reviveSession!(saved!);
      await host.waitForHosts();
      expect(host.hub().session(saved!.sessionId)?.createdAt).toBe(saved!.createdAt);
      // Native sessions get the shared host model runtime (S.1), never the gateway stand-in.
      expect(host.sessionHostOptions[0]).toHaveProperty('modelDependencies');
      expect(host.hub().channelTypes()).not.toContain(MODEL_GATEWAY_FRAME_TYPE);
      await expect(gatewayCall(host.hub(), 'attach', {})).rejects.toThrow('is not mounted');
    } finally {
      await host.stop();
    }
  });

  it('refuses a non-loopback --host without --contained before starting anything', async () => {
    for (const host of ['0.0.0.0', '192.168.1.10', '::', 'example.com']) {
      const run = await startRuntime({ host });
      try {
        await expect(run.settled).resolves.toMatchObject({
          message: `--host ${host} is not a loopback address. Only a --contained server may listen on it.`,
        });
        expect(run.logSinkStart).not.toHaveBeenCalled();
        expect(run.listening).not.toHaveBeenCalled();
      } finally {
        await run.stop(`--host ${host} is not a loopback address. Only a --contained server may listen on it.`);
        vi.restoreAllMocks();
      }
    }
  });

  it('accepts a loopback --host on a host server', async () => {
    const run = await startRuntime({ host: '127.0.0.1' });
    try {
      await run.waitForListening();
      expect(run.serverOptions()).toMatchObject({ host: '127.0.0.1' });
      expect(run.serverOptions()).not.toHaveProperty('publicRoutes');
    } finally {
      await run.stop();
    }
  });

  it('publishes only the requested stopped sidebar preset without opening session resources', async () => {
    vi.spyOn(backgroundSyncs, 'syncedBuildKeys').mockResolvedValue({ webKey: 'sidebar', nativeKey: undefined });
    const presets = ['minimal', 'other'];
    const plugins = [...presets, 'live-only'].map((slot) => ({
      slot,
      pluginId: slot,
      packageDir: '/' + slot,
      isHost: false,
    }));
    vi.spyOn(webBuilds, 'readGlobalWebBuildRecord').mockResolvedValue({ key: 'sidebar', plugins } as never);
    const run = await startRuntime(
      {},
      {
        environment: { TEST_SECRET: 'not-for-saved-readers' },
        prepare: async (root, directory, seed) => {
          fs.mkdirSync(path.join(root, '.git'));
          fs.mkdirSync(path.join(root, '.po'), { recursive: true });
          fs.writeFileSync(
            path.join(root, '.po', 'presets.yaml'),
            JSON.stringify({ layers: { extra: { packages: [] } }, preset: { minimal: [], other: [] } }),
          );
          await (await createWorkspaceRegistryAsync({ directory })).add({ id: 'w', root });
          for (const sessionId of presets)
            seed.push({
              sessionId,
              workspaceId: 'w',
              cwd: root,
              name: sessionId,
              createdAt: new Date().toISOString(),
            });
        },
      },
    );
    try {
      await run.waitForListening();
      await vi.waitFor(() =>
        expect(
          run
            .hub()
            .workspaces()
            .some((w) => w.id === 'w' && w.available),
        ).toBe(true),
      );
      expect(sessionHistory.readResumeMetadata).not.toHaveBeenCalled();
      const agentDirectory = path.join(run.root, 'home', '.po', 'agent');
      const extra = { packageName: 'extra-package', contentRevision: 'current' };
      const receipt = sessionExtensionReceipt({ layer: 'extra', packages: [extra] });
      vi.mocked(sessionHistory.readResumeMetadata).mockImplementation(async (_, preset) => ({
        selection: { preset, domains: [], state: { extensions: [preset === 'other' ? receipt : 'stale'] } },
        origin: { directories: { agentDirectory } },
      }));
      const bundler = run.bundler.mock.results[0]!.value;
      vi.spyOn(bundler, 'packageEntries').mockResolvedValue([
        { ...extra, scopes: ['session'], owners: [{ layer: 'extra' }] },
      ] as never);
      const roots = vi
        .spyOn(bundler, 'packageRoots')
        .mockImplementation((_root, preset) => ['/' + preset, '/live-only']);
      const publication = vi.mocked(web.createWebCompositions).mock.results[0]!.value;
      const publish = vi
        .spyOn(publication, 'publish')
        .mockImplementation(
          (_mount, _build, _channels, slots) =>
            ({ composition: { scope: 'session', plugins: slots }, changed: true }) as never,
        );
      const api = run.serverOptions();
      const records = api.dormantSessions!();
      expect(records).toHaveLength(2);
      const transcript = vi.spyOn(sessionHistory, 'readSqliteTranscript').mockResolvedValue({
        entries: [{ timestamp: 1700000000000, message: 'private' }],
      } as never);
      const status = { branch: 'feature', dirty: true };
      const git = vi.spyOn(sessionHistory, 'readSessionGitStatus').mockResolvedValue(status);
      await expect(api.readDormantSummary!(records[0]!, () => true)).resolves.toEqual({
        git: status,
        updatedAt: '2023-11-14T22:13:20.000Z',
      });
      expect(transcript).toHaveBeenCalledWith(
        expect.anything(),
        records[0]!.sessionId,
        { limit: 1 },
        expect.anything(),
        {
          sessionId: records[0]!.sessionId,
          workspaceRoot: run.root,
          groupingRoot: run.root,
          workspaceId: 'w',
        },
      );
      expect(git).toHaveBeenCalledWith(run.root, expect.anything());
      expect(sessionHistory.readResumeMetadata).not.toHaveBeenCalled();
      expect(publish).not.toHaveBeenCalled();
      transcript.mockRejectedValueOnce(new Error('wrong placement'));
      await expect(api.readDormantSummary!(records[1]!, () => true)).rejects.toThrow('wrong placement');
      expect(git).toHaveBeenCalledTimes(1);
      let release!: () => void;
      git.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            release = () => resolve(undefined);
          }),
      );
      const concurrent = [...records, ...records].map((record) => api.readDormantSummary!(record, () => true));
      await expect(api.readDormantSummary!(records[0]!, () => true)).resolves.toBeUndefined();
      await vi.waitFor(() => {
        expect(transcript).toHaveBeenCalledTimes(6);
        expect(git).toHaveBeenCalledTimes(2);
      });
      release();
      for (const summary of await Promise.all(concurrent))
        expect(summary).toEqual({ updatedAt: '2023-11-14T22:13:20.000Z' });
      expect(git).toHaveBeenCalledTimes(2);
      for (const record of records) {
        const composition = await api.readDormantSidebar!(record, () => true);
        expect(composition).toMatchObject({ scope: 'session', plugins: [record.sessionId, 'live-only'] });
        expect(roots).toHaveBeenCalledWith(run.root, record.sessionId, record.sessionId === 'other' ? ['extra'] : []);
      }
      vi.mocked(sessionHistory.readResumeMetadata).mockResolvedValueOnce({
        selection: { preset: 'withdrawn', domains: [] },
        origin: {},
      });
      await expect(api.readDormantSidebar!(records[0]!, () => true)).rejects.toThrow();
      const current = vi.fn().mockReturnValueOnce(true).mockReturnValue(false);
      expect(await api.readDormantSidebar!(records[0]!, current)).toBeUndefined();
      expect(publish).toHaveBeenCalledTimes(2);
      const load = vi.spyOn(bundler, 'readDormantApi').mockResolvedValue(new Response('ok'));
      const request = new Request('https://example.invalid/settings');
      const other = records.find((record) => record.sessionId === 'other')!;
      const beforeReads = vi.mocked(sessionHistory.readResumeMetadata).mock.calls.length;
      const [response, sidebar] = await Promise.all([
        api.readDormantApi!(other, 'settings', request, () => true),
        api.readDormantSidebar!(other, () => true),
      ]);
      expect(await response?.text()).toBe('ok');
      expect(sidebar).toMatchObject({ scope: 'session' });
      expect(sessionHistory.readResumeMetadata).toHaveBeenCalledTimes(beforeReads + 1);
      expect(load.mock.calls[0]![1]).toMatchObject({
        preset: 'other',
        activeLayers: ['extra'],
        extraLayers: ['extra'],
      });
      const input = load.mock.calls[0]![3] as { environment: object };
      expect(input.environment).toEqual({ PI_CODING_AGENT_DIR: agentDirectory });
      expect(Object.isFrozen(input.environment)).toBe(true);
      vi.mocked(sessionHistory.readResumeMetadata).mockResolvedValueOnce({
        selection: { preset: 'other', domains: [] },
        origin: { directories: { agentDirectory: '/different' } },
      });
      expect(await api.readDormantApi!(other, 'settings', request, () => true)).toBeUndefined();
      const artifacts = new Request('https://example.invalid/');
      expect(await api.readDormantApi!(other, 'artifacts', artifacts, () => true)).toBeUndefined();
      const pin = (artifactDirectory: string) =>
        vi.mocked(sessionHistory.readResumeMetadata).mockResolvedValueOnce({
          selection: { preset: 'other', domains: [] },
          origin: { directories: { agentDirectory, artifactDirectory } },
        });
      const folder = path.join(run.root, '.po', 'artifacts', 'other');
      fs.mkdirSync(folder, { recursive: true });
      pin(path.dirname(folder));
      expect(await api.readDormantApi!(other, 'artifacts', artifacts, () => true)).toBeUndefined();
      expect(load).toHaveBeenCalledOnce();
      pin(folder);
      load.mockResolvedValueOnce(new Response('admitted'));
      expect(await (await api.readDormantApi!(other, 'artifacts', artifacts, () => true))?.text()).toBe('admitted');
      expect(load.mock.calls[1]![3]).toMatchObject({ environment: { PO_SESSION_ARTIFACT_DIR: folder } });
      expect(run.sessionHostOptions).toHaveLength(0);
      expect(run.hub().snapshot()).toHaveLength(0);
    } finally {
      await run.stop();
    }
  });

  it('finishes root preparation before activating and refreshing a new publication', async () => {
    let key = 'before';
    vi.spyOn(backgroundSyncs, 'syncedBuildKeys').mockImplementation(async () => ({
      webKey: key,
      nativeKey: undefined,
    }));
    vi.spyOn(webBuilds, 'readGlobalWebBuildRecord').mockImplementation(
      async (_root, key) => ({ key, plugins: [] }) as never,
    );
    const run = await startRuntime({});
    let unblock: (() => void) | undefined;
    try {
      await run.waitForListening();
      const refreshes = vi.mocked(run.hub().refreshSessionCompositions!);
      refreshes.mockClear();
      const publication = vi.mocked(web.createWebCompositions).mock.results[0]!.value;
      const prepare = vi.spyOn(publication, 'prepare');
      const bundler = run.bundler.mock.results[0]!.value;
      const entries = bundler.packageEntries.bind(bundler);
      const held = vi.spyOn(bundler, 'packageEntries').mockImplementationOnce(async (root) => {
        await new Promise<void>((resolve) => {
          unblock = resolve;
        });
        return entries(root);
      });
      key = 'after';
      const first = run.backgroundSync.mock.calls[0]![0].onExit!(0, { staged: false, newlyWanted: [] });
      await vi.waitFor(() => expect(unblock).toBeDefined());
      // No pointer or shell activates while root preparation can still yield.
      expect(prepare).not.toHaveBeenCalled();
      expect(refreshes).not.toHaveBeenCalled();
      unblock!();
      await first;
      expect(prepare).toHaveBeenCalledOnce();
      expect(refreshes).toHaveBeenCalledOnce();
      held.mockRestore();
    } finally {
      unblock?.();
      await run.stop();
    }
  });

  it('publishes both builds when a native-only refresh overlaps a full one', async () => {
    const requested = vi.fn();
    const createRefresh = sharedBuildRefreshes.createSharedBuildRefresh;
    vi.spyOn(sharedBuildRefreshes, 'createSharedBuildRefresh').mockImplementation((options) => {
      const builds = createRefresh(options);
      return {
        ...builds,
        refresh: (generation, only) => {
          requested(only);
          return builds.refresh(generation, only);
        },
      };
    });
    vi.spyOn(watchers, 'createWatcherService').mockReturnValue({ add() {}, remove() {}, close() {} } as never);
    let keys = { webKey: 'w1', nativeKey: 'n1' };
    vi.spyOn(backgroundSyncs, 'syncedBuildKeys').mockImplementation(async () => keys);
    vi.spyOn(webBuilds, 'readGlobalWebBuildRecord').mockImplementation(
      async (_root, key) => ({ key, plugins: [] }) as never,
    );
    vi.spyOn(nativeBuilds, 'readGlobalNativeBuildRecord').mockImplementation(
      async (_root, key) => ({ key, plugins: [] }) as never,
    );
    const web = new Set<string>();
    const native = new Set<string>();
    const run = await startRuntime(
      {},
      {
        compositions: {
          publish: (_mount, build) => void web.add(build.key) as never,
          publishNative: (_mount, build) => void native.add(build.key) as never,
        },
      },
    );
    let unblock: (() => void) | undefined;
    try {
      await run.waitForListening();
      const bundler = run.bundler.mock.results[0]!.value;
      const entries = bundler.packageEntries.bind(bundler);
      vi.spyOn(bundler, 'packageEntries').mockImplementationOnce(async (root) => {
        await new Promise<void>((resolve) => {
          unblock = resolve;
        });
        return entries(root);
      });
      const { onExit } = run.backgroundSync.mock.calls[0]![0];
      keys = { webKey: 'w2', nativeKey: 'n1' };
      const full = onExit!(0, { staged: false, newlyWanted: [] });
      await vi.waitFor(() => expect(unblock).toBeDefined());
      keys = { webKey: 'w2', nativeKey: 'n2' };
      const nativeOnly = onExit!(0, { staged: true, newlyWanted: ['native'] });
      // Release the full run only after the native-only request overlaps it.
      await vi.waitFor(() => expect(requested).toHaveBeenLastCalledWith('native'));
      unblock!();
      await Promise.all([full, nativeOnly]);
      expect([...web]).toEqual(['w1', 'w2']);
      expect([...native]).toEqual(['n1', 'n2']);
    } finally {
      unblock?.();
      await run.stop();
    }
  });

  it('announces the mounts a refresh published before a workspace mount throws', async () => {
    vi.spyOn(watchers, 'createWatcherService').mockReturnValue({ add() {}, remove() {}, close() {} } as never);
    let key = 'before';
    vi.spyOn(backgroundSyncs, 'syncedBuildKeys').mockImplementation(async () => ({
      webKey: key,
      nativeKey: undefined,
    }));
    vi.spyOn(webBuilds, 'readGlobalWebBuildRecord').mockImplementation(
      async (_root, key) => ({ key, plugins: [] }) as never,
    );
    const served = new Map<string, string>();
    let broken: string | undefined;
    const run = await startRuntime(
      {},
      {
        compositions: {
          publish: (mount, build) => {
            if (mount.scope === 'workspace' && mount.workspaceId === broken) throw new Error('mount failed');
            const changed = served.get(JSON.stringify(mount)) !== build.key;
            served.set(JSON.stringify(mount), build.key);
            return { composition: { scope: mount, key: build.key }, changed } as never;
          },
        },
      },
    );
    try {
      await run.waitForListening();
      const admit = async (name: string) => {
        const root = path.join(run.root, name);
        fs.mkdirSync(path.join(root, '.git'), { recursive: true });
        return (await run.hub().admitWorkspace({ root })).id;
      };
      const healthy = await admit('healthy');
      broken = await admit('broken');
      const touched = vi.spyOn(run.hub(), 'touchCompositions');
      const refreshes = vi.mocked(run.hub().refreshSessionCompositions!);
      refreshes.mockClear();
      key = 'after';
      await run.backgroundSync.mock.calls[0]![0].onExit!(0, { staged: false, newlyWanted: [] });
      expect(touched.mock.calls).toEqual([[[{ scope: 'host' }, { scope: 'workspace', workspaceId: healthy }]]]);
      // The retries find the build already active, so only the pass that activated it can tell live sessions.
      expect(refreshes).toHaveBeenCalledOnce();
      // With a mount left behind, an admission still publishes its own workspace.
      touched.mockClear();
      const late = await admit('late');
      expect(touched.mock.calls).toEqual([[[{ scope: 'workspace', workspaceId: late }]]]);
      // Once the mount recovers, the next admission catches it up.
      touched.mockClear();
      const recovered = broken;
      broken = undefined;
      const last = await admit('last');
      expect(touched.mock.calls).toEqual([
        [
          [
            { scope: 'workspace', workspaceId: recovered },
            { scope: 'workspace', workspaceId: last },
          ],
        ],
      ]);
      expect(refreshes).toHaveBeenCalledOnce();
    } finally {
      await run.stop();
    }
  });

  it('publishes every mount once when an admission finds a new build', async () => {
    vi.spyOn(watchers, 'createWatcherService').mockReturnValue({ add() {}, remove() {}, close() {} } as never);
    let key = 'before';
    vi.spyOn(backgroundSyncs, 'syncedBuildKeys').mockImplementation(async () => ({
      webKey: key,
      nativeKey: undefined,
    }));
    vi.spyOn(webBuilds, 'readGlobalWebBuildRecord').mockImplementation(
      async (_root, key) => ({ key, plugins: [] }) as never,
    );
    const publish = vi.fn();
    const run = await startRuntime({}, { compositions: { publish } });
    try {
      await run.waitForListening();
      const admit = async (name: string) => {
        const root = path.join(run.root, name);
        fs.mkdirSync(path.join(root, '.git'), { recursive: true });
        return (await run.hub().admitWorkspace({ root })).id;
      };
      const first = await admit('first');
      publish.mockClear();
      key = 'after';
      const second = await admit('second');
      expect(publish.mock.calls.map(([mount, build]) => [mount, build.key])).toEqual([
        [{ scope: 'host' }, 'after'],
        [{ scope: 'workspace', workspaceId: first }, 'after'],
        [{ scope: 'workspace', workspaceId: second }, 'after'],
      ]);
    } finally {
      await run.stop();
    }
  });

  it('re-reads the served native build when its packages moved and signs nothing', async () => {
    vi.spyOn(watchers, 'createWatcherService').mockReturnValue({ add() {}, remove() {}, close() {} } as never);
    vi.spyOn(backgroundSyncs, 'syncedBuildKeys').mockResolvedValue({ webKey: undefined, nativeKey: 'n1' });
    vi.spyOn(serverCandidates, 'readCompositionLocales').mockResolvedValue({});
    let packageDir = '/old/alpha';
    const read = vi.spyOn(nativeBuilds, 'readGlobalNativeBuildRecord').mockImplementation(async (_root, key) => ({
      key,
      pluginsDirectory: '/plugins',
      pluginEntries: { [`alpha.${packageDir}`]: 'alpha.js' },
      plugins: [{ pluginId: 'alpha', slot: `alpha.${packageDir}`, packageDir, isHost: false }],
    }));
    const prepare = vi.fn(async () => true);
    const served = new Map<string, unknown>();
    const run = await startRuntime(
      {},
      {
        prepare: async () => {
          const originalBundler = bundlers.createBundlerService;
          vi.spyOn(bundlers, 'createBundlerService').mockImplementation((...args) => ({
            ...originalBundler(...args),
            packageRoots: () => [packageDir],
          }));
        },
        compositions: {
          prepare,
          publishNative: (mount, build, _channels, pluginIds) =>
            void served.set(mount.scope, [pluginIds, build.pluginEntries]) as never,
        },
      },
    );
    try {
      await run.waitForListening();
      const mounted = [['alpha'], { alpha: 'alpha.js' }];
      expect(served.get('host')).toEqual(mounted);
      const refreshes = vi.mocked(run.hub().refreshSessionCompositions!);
      const { onExit } = run.backgroundSync.mock.calls[0]![0];
      const pickUp = async (staged: boolean) => {
        served.clear();
        refreshes.mockClear();
        await onExit!(0, { staged, newlyWanted: staged ? ['native'] : [] });
        return refreshes.mock.calls.length;
      };
      prepare.mockClear();
      for (const staged of [false, true]) {
        packageDir = `/moved-${String(staged)}/alpha`;
        expect(await pickUp(staged)).toBe(1);
        expect(served.get('host')).toEqual(mounted);
        expect(await pickUp(staged)).toBe(0);
      }
      // An unreadable record leaves the served one in place.
      read.mockRejectedValueOnce(new Error('torn record'));
      expect(await pickUp(false)).toBe(0);
      expect(served.get('host')).toEqual(mounted);

      // An admission that finds the packages moved brings the other mounts along.
      packageDir = '/admitted/alpha';
      served.clear();
      const root = path.join(run.root, 'admitted');
      fs.mkdirSync(path.join(root, '.git'), { recursive: true });
      await run.hub().admitWorkspace({ root });
      expect(served.get('host')).toEqual(mounted);
      expect(served.get('workspace')).toEqual(mounted);
      expect(prepare).not.toHaveBeenCalled();
    } finally {
      await run.stop();
    }
  });

  it('republishes live session compositions only when a pickup publishes a new build', async () => {
    // macOS can deliver the fixture's own config write late. That starts an extra pass, which would
    // use up the failures planned below. Only the pickups in this test may start one.
    vi.spyOn(watchers, 'createWatcherService').mockReturnValue({
      add() {},
      remove() {},
      close() {},
    } as never);
    let keys = { webKey: 'w1', nativeKey: 'n1' };
    const missing = new Set<string>();
    vi.spyOn(backgroundSyncs, 'syncedBuildKeys').mockImplementation(async () => keys);
    vi.spyOn(webBuilds, 'readGlobalWebBuildRecord').mockImplementation(async (_root, key) =>
      missing.has(key) ? undefined : ({ key, plugins: [] } as never),
    );
    vi.spyOn(nativeBuilds, 'readGlobalNativeBuildRecord').mockImplementation(async (_root, key) =>
      missing.has(key) ? undefined : ({ key, plugins: [] } as never),
    );
    const run = await startRuntime({});
    try {
      await run.waitForListening();
      const refreshes = vi.mocked(run.hub().refreshSessionCompositions!);
      // Both builds published together at start: one refresh.
      expect(refreshes).toHaveBeenCalledOnce();
      const pickUp = async (next: typeof keys) => {
        keys = next;
        refreshes.mockClear();
        await run.backgroundSync.mock.calls[0]![0].onExit!(0, { staged: false, newlyWanted: [] });
        return refreshes.mock.calls.length;
      };
      expect(await pickUp({ webKey: 'w1', nativeKey: 'n1' })).toBe(0);
      expect(await pickUp({ webKey: 'w2', nativeKey: 'n1' })).toBe(1);
      expect(await pickUp({ webKey: 'w2', nativeKey: 'n2' })).toBe(1);
      missing.add('w3');
      expect(await pickUp({ webKey: 'w3', nativeKey: 'n2' })).toBe(0);
      missing.delete('w3');
      const publication = vi.mocked(web.createWebCompositions).mock.results[0]!.value;
      const prepare = vi.spyOn(publication, 'prepare');
      // Exhaust the initial attempt and both automatic retries without publishing either key.
      const failure = new Error('worker signing failed');
      prepare.mockRejectedValueOnce(failure).mockRejectedValueOnce(failure).mockRejectedValueOnce(failure);
      expect(await pickUp({ webKey: 'w3', nativeKey: 'n3' })).toBe(0);
      expect(prepare).toHaveBeenCalledTimes(3);
      // The same pointer can recover from a transient failure within the next pickup.
      prepare.mockClear().mockRejectedValueOnce(failure);
      expect(await pickUp({ webKey: 'w3', nativeKey: 'n3' })).toBe(1);
      expect(prepare).toHaveBeenCalledTimes(2);
    } finally {
      await run.stop();
    }
  });
});

describe('live session API lifecycle', () => {
  it('defers targeted session replacement through delegation handoff and keeps an absent sibling live', async () => {
    const items: BackgroundWorkItem[] = [];
    let duringLoad: (() => void) | undefined;
    const request = new AsyncLocalStorage<string>();
    const reloadPackages = vi.fn<NonNullable<HeadlessSessionHost['reloadPackages']>>(async () => undefined);
    const entry = (packageName: string, url: string) => ({
      packageName,
      url,
      module: packageName,
      entry: packageName,
      scopes: ['session'] as const,
      required: false,
      owners: [{ preset: 'minimal', layer: 'default' }],
    });
    const sibling = entry('b', 'b1');
    let entries = [entry('a', 'a1'), sibling];
    const run = await startRuntime(
      { contained: true, workspaceId: 'w1' },
      {
        prepare: async () => {
          const originalBundler = bundlers.createBundlerService;
          vi.spyOn(bundlers, 'createBundlerService').mockImplementation((...args) => {
            const service = originalBundler(...args);
            return {
              ...service,
              packageEntries: async (root) => {
                await service.packageEntries(root);
                return entries;
              },
            };
          });
        },
        onHub() {
          vi.mocked(serverPlugins.loadServerPackages).mockImplementation(async (scope) => {
            if (scope === 'host') return loadSandboxDatabase();
            if (scope !== 'session') return { entries: [], packages: [] };
            duringLoad?.();
            return {
              entries,
              packages: entries.map((declaration) => ({
                declaration,
                plugin: defineEffectServerPlugin({
                  name: declaration.packageName,
                  session: { roots: [], contributions: {} },
                }),
              })),
            };
          });
        },
        liveHost: async (options) =>
          ({
            runtime: {
              sessionId: options.sessionId,
              exited: new Promise(() => undefined),
              customSnapshot: async () => ({ available: false }),
              readResumeStatistics: async () => ({ messageCount: 0 }),
              session: { snapshot: async () => ({ groups: [] }) },
              runAtToolBoundary: async (operation: () => Promise<unknown>) => operation(),
              readState: async () => ({ isStreaming: false, isCompacting: false }),
            },
            preparePackages: async (scope: serverPlugins.PoServerScope) => {
              await scope.bind(PO_BACKGROUND_WORK_CONTRACT, {
                generation: 'test',
                register: vi.fn(),
                snapshot: () => {
                  expect(request.getStore()).toBeUndefined();
                  return { items, errors: [] };
                },
              });
            },
            activatePackages: vi.fn(),
            reloadPackages,
            canDispatch: () => true,
            onPresentationFrame: () => () => {},
            dispose: vi.fn(),
          }) as unknown as HeadlessSessionHost,
      },
    );
    try {
      await run.waitForListening();
      await run.hub().pluginRegistry.invoke(
        {
          mount: { scope: 'host' },
          service: CONTAINED_SESSIONS_SERVICE,
          method: 'createSession',
          input: { cwd: run.root, name: 'Live', interaction: 'unattended' },
        },
        'client-to-server',
        { connectionId: 'host' },
      );
      const sessionId = run.sessionHostOptions[0]!.sessionId;
      const improve = (await run.hub().sessionParentScope('w1')).resolve(PO_SELF_IMPROVE_CONTRACT)!;
      const reload = () =>
        request.run('submitting tool', () => improve.reload({ scope: 'session', sessionId, packages: ['a'] }));
      vi.mocked(mcp.loadMcpPlugins).mockClear();
      entries = [entry('a', 'a2')];
      const before = reloadPackages.mock.calls.length;
      // The assignment has returned, but Team may not have allocated a child yet.
      items.push({ sessionId, provider: 'po-task', id: 'task-5:request' });
      await expect(reload()).rejects.toThrow('Package reload deferred');
      items[0] = { sessionId, provider: 'team-direct-runs', id: 'child', status: 'running' };
      await expect(reload()).rejects.toThrow('Package reload deferred');
      items[0] = { ...items[0]!, status: 'completed' };
      await expect(reload()).rejects.toThrow('Package reload deferred');
      expect(reloadPackages).toHaveBeenCalledTimes(before);
      items.pop();
      duringLoad = () => items.push({ sessionId, provider: 'po-task', id: 'task-6:request' });
      await expect(reload()).rejects.toThrow('Package reload deferred');
      expect(reloadPackages).toHaveBeenCalledTimes(before);
      duringLoad = undefined;
      items.length = 0;
      expect((await reload()).removed).toEqual([]);
      expect(reloadPackages).toHaveBeenCalledTimes(before + 1);
      expect(reloadPackages).toHaveBeenLastCalledWith(
        [sibling, entries[0]],
        expect.arrayContaining(['a', 'b']),
        undefined,
      );
      entries = [];
      expect((await reload()).removed).toEqual(['a']);
      expect(reloadPackages).toHaveBeenLastCalledWith([sibling], ['b'], undefined);
      expect(mcp.loadMcpPlugins).not.toHaveBeenCalled();
    } finally {
      await run.stop();
    }
  }, 30000);

  it('watches same-name preset changes and repairs in two workspaces without waiting on a held turn', async () => {
    let hub!: hubs.HeadlessHubOptions;
    const notices: string[] = [];
    const published = new Map<string, readonly string[]>();
    const mcpLayers = new Map<string, string[]>();
    let held: Promise<void> | undefined;
    let release!: () => void;
    const entered = vi.fn();
    const run = await startRuntime(
      {},
      {
        onHub: (options) => {
          hub = options;
        },
        notice: (message) => notices.push(message),
        liveHost: async (options) => {
          const reloadPackages: HeadlessSessionHost['reloadPackages'] = async (_entries, _installed, replacement) => {
            const selection = await options.resolveSelection!(options.selection);
            published.set(options.cwd, selection.activeLayers);
            mcpLayers.set(
              options.cwd,
              replacement!.mcpPlugins.map(({ plugin }) => plugin.name),
            );
          };
          return {
            runtime: {
              sessionId: options.sessionId,
              exited: new Promise(() => undefined),
              customSnapshot: async () => ({ available: false }),
              readResumeStatistics: async () => ({ messageCount: 0 }),
              session: { snapshot: async () => ({ groups: [] }) },
              runAtToolBoundary: async (operation: () => Promise<unknown>) => {
                if (options.sessionName === 'first' && held) {
                  entered();
                  await held;
                }
                return operation();
              },
              readState: async () => ({ isStreaming: false, isCompacting: false }),
            },
            preparePackages: vi.fn(),
            activatePackages: vi.fn(),
            reloadPackages,
            canDispatch: () => true,
            onPresentationFrame: () => () => {},
            dispose: vi.fn(),
          } as unknown as HeadlessSessionHost;
        },
      },
    );
    try {
      await run.waitForListening();
      const first = path.join(run.root, 'first');
      const second = path.join(run.root, 'second');
      const file = (root: string) => path.join(root, '.po', 'presets.yaml');
      const write = (root: string, layer: string) =>
        fs.writeFileSync(
          file(root),
          JSON.stringify({
            layers: { [layer]: { packages: [] } },
            preset: { minimal: [layer] },
          }),
        );
      for (const cwd of [first, second]) {
        fs.mkdirSync(path.dirname(file(cwd)), { recursive: true });
        write(cwd, 'red');
      }
      // Seed both files before either watcher can start a reload outside the hold.
      for (const cwd of [first, second]) {
        await hub.createSession!({ cwd, name: path.basename(cwd), selection: { preset: 'minimal' } });
      }
      const waitFor = (root: string, layers: string[]) =>
        vi.waitFor(() => expect(published.get(root)).toEqual(layers), { timeout: 30_000 });
      // macOS drops file events under heavy disk load and the watcher recovers on the next real change,
      // so repeat the change, slower than the settle time, until it is seen.
      const until = async (change: () => void, check: () => void) => {
        change();
        const repeat = setInterval(change, 2000);
        try {
          await vi.waitFor(check, { timeout: 30_000 });
        } finally {
          clearInterval(repeat);
        }
      };
      held = new Promise<void>((done) => {
        release = done;
      });
      await until(
        () => write(first, 'blue'),
        () => expect(entered).toHaveBeenCalled(),
      );
      await until(
        () => write(second, 'green'),
        () => expect(published.get(second)).toEqual(['green']),
      );
      expect(published.get(first)).not.toEqual(['blue']);
      release();
      await waitFor(first, ['blue']);
      await until(
        () => fs.writeFileSync(file(first), 'preset: ['),
        () => expect(notices.some((text) => text.includes('Extension check of') && text.includes('failed'))).toBe(true),
      );
      expect(published.get(first)).toEqual(['blue']);
      const replacement = {
        declaration: {
          packageName: 'red',
          owners: [{ preset: 'minimal', layer: 'red' }],
          module: 'red',
          entry: 'red',
          sha256: '0'.repeat(64),
        },
        plugin: { name: 'red', session: { tools: [] } },
      };
      vi.mocked(mcp.loadMcpPlugins).mockImplementation(async ({ activeLayers }) => ({
        plugins: activeLayers.includes('red') ? [replacement] : [],
      }));
      await until(
        () => {
          write(first, 'red');
          write(first, 'blue');
          write(first, 'red');
        },
        () => expect(published.get(first)).toEqual(['red']),
      );
      expect(mcpLayers.get(first)).toEqual(['red']);
      await until(
        () => {
          write(first, 'red');
          fs.unlinkSync(file(first));
        },
        () => expect(published.get(first)).toEqual([]),
      );
      expect(mcpLayers.get(first)).toEqual([]);
      expect(published.get(second)).toEqual(['green']);
      expect(mcpLayers.get(second)).toEqual([]);
      expect(run.sessionHostOptions).toHaveLength(2);
    } finally {
      release?.();
      await run.stop();
    }
  }, 180_000);

  it.each(['release', 'close', 'shutdown', 'runtime-failure', 'activation-failure'] as const)(
    'creates and serves a configured live session, then cleans up on %s',
    async (ending) => {
      const dispose = vi.fn(async () => {
        if (ending === 'runtime-failure') throw new Error('Agent shutdown failed');
      });
      const quiesce = vi.fn(async () => undefined);
      const preparePackages = vi.fn();
      const activatePackages = vi.fn(async () => {
        if (ending === 'activation-failure') throw new Error('Session activation failed');
      });
      const reloadPackages = vi.fn<NonNullable<HeadlessSessionHost['reloadPackages']>>(async () => undefined);
      const refreshSelection = vi.fn(async () => undefined);
      const stopPresentation = vi.fn();
      const originalApis = sessionApis.serveSessionApis;
      const closeApi = vi.fn();
      const mounted = vi.spyOn(sessionApis, 'serveSessionApis').mockImplementation((options) =>
        originalApis({
          ...options,
          apis: [
            {
              basePath: 'echo',
              start: (context) => {
                return {
                  fetch: async (request) =>
                    Response.json({
                      sessionId: context.sessionId,
                      workspaceId: context.workspaceId,
                      path: new URL(request.url).pathname,
                      query: new URL(request.url).search,
                      method: request.method,
                      body: await request.text(),
                      header: request.headers.get('x-test'),
                    }),
                  close: closeApi,
                };
              },
            },
          ],
        }),
      );
      // Control the sync boundary separately from the real hub, scope and session queues.
      let releaseReady!: () => void;
      const ready = new Promise<void>((resolve) => {
        releaseReady = resolve;
      });
      const prepareReload = vi.fn(async (_roots: string[], validate: () => void) => {
        validate();
        await ready;
        validate();
      });
      vi.spyOn(backgroundSyncs, 'createReloadPreparation').mockReturnValue(prepareReload);
      const run = await startRuntime(
        { contained: true, workspaceId: 'w1' },
        {
          // The agent host is controlled. The hub, session API server and scopes are real.
          liveHost: async (options) =>
            ({
              runtime: {
                sessionId: options.sessionId,
                exited: new Promise(() => undefined),
                customSnapshot: async () => ({ available: false }),
                readResumeStatistics: async () => ({ messageCount: 0 }),
                session: { snapshot: async () => ({ groups: [] }) },
                runAtToolBoundary: async (operation: () => Promise<unknown>) => operation(),
                readState: async () => ({ isStreaming: false, isCompacting: false }),
              },
              preparePackages,
              quiesce,
              activatePackages,
              reloadPackages,
              refreshSelection,
              canDispatch: () => true,
              onPresentationFrame: () => stopPresentation,
              dispose,
            }) as unknown as HeadlessSessionHost,
        },
      );
      try {
        await run.waitForListening();
        const opening = run.hub().pluginRegistry.invoke(
          {
            mount: { scope: 'host' },
            service: CONTAINED_SESSIONS_SERVICE,
            method: 'createSession',
            input: {
              cwd: run.root,
              name: 'Live',
              interaction: 'unattended',
              selection: { preset: 'minimal', domains: [], profile: null, modes: ['quiet'] },
              tools: ['read'],
            },
          },
          'client-to-server',
          { connectionId: 'host' },
        );
        if (ending === 'activation-failure') {
          await expect(opening).rejects.toThrow('Session activation failed');
          const id = run.sessionHostOptions[0]!.sessionId;
          expect(run.hub().session(id)).toBeUndefined();
          expect(run.sessions().list()).toEqual([]);
          expect(dispose).toHaveBeenCalledOnce();
          expect(preparePackages).toHaveBeenCalledOnce();
          expect(activatePackages).toHaveBeenCalledOnce();
          expect(quiesce).toHaveBeenCalledOnce();
          expect(quiesce).toHaveBeenCalledBefore(closeApi);
          expect(quiesce).toHaveBeenCalledBefore(dispose);
          const context = await vi.mocked(harnessContexts.buildHarnessContext).mock.results.at(-1)!.value;
          expect(context.cleanup).toHaveBeenCalled();
          expect(
            (
              await run
                .hub()
                .requestSessionApi({ sessionId: id, cwd: run.root }, { basePath: 'echo', method: 'GET', path: '/' })
            ).status,
          ).toBe(404);
          return;
        }
        const created = (await opening) as { sessionId: string; cwd: string; workspaceId: string };
        const id = created.sessionId;
        expect(created).toMatchObject({ cwd: run.root, workspaceId: 'w1' });
        expect(run.hub().session(id)).toMatchObject({ name: 'Live', interaction: 'unattended', workspaceId: 'w1' });
        expect(run.sessionHostOptions[0]).toMatchObject({
          allowedTools: ['read'],
          selection: { preset: 'minimal', domains: [], state: { mode: ['quiet'] } },
        });
        expect(preparePackages).toHaveBeenCalledOnce();
        expect(activatePackages).toHaveBeenCalledExactlyOnceWith([]);
        const options = mounted.mock.calls[0]![0];
        expect(options.environment).toBe(run.sessionHostOptions[0]!.environment);
        expect(options.workspaceRoot).toBe(run.root);
        options.publishActivity!({ label: 'Reading' });
        options.publishSummary!('A durable summary');
        expect(run.hub().session(id)).toMatchObject({ activity: { label: 'Reading' }, summary: 'A durable summary' });
        await expect
          .poll(() => run.sessions().list())
          .toContainEqual(
            expect.objectContaining({ sessionId: id, summary: 'A durable summary', interaction: 'unattended' }),
          );
        await expect(options.shareFile!('report.txt', 'Report')).rejects.toThrow('Remote access is off');
        await expect(options.shareRegisteredFile!({} as never)).rejects.toThrow('Remote access is off');
        const request = { basePath: 'missing', path: '/', method: 'GET' };
        const echoed = await run.hub().requestSessionApi(created, {
          basePath: 'echo',
          path: '/message?limit=2',
          method: 'POST',
          body: 'hello',
          headers: { 'x-test': 'admitted' },
        });
        expect(echoed.status).toBe(200);
        expect(await echoed.json()).toEqual({
          sessionId: id,
          workspaceId: 'w1',
          path: '/message',
          query: '?limit=2',
          method: 'POST',
          body: 'hello',
          header: 'admitted',
        });
        expect((await run.hub().requestSessionApi(created, request)).status).toBe(404);
        expect(
          (await run.hub().requestSessionApi({ ...created, cwd: path.join(run.root, 'wrong') }, request)).status,
        ).toBe(404);
        for (const basePath of ['Bad', '../settings', 'settings/other']) {
          const response = await run.hub().requestSessionApi(created, { ...request, basePath });
          expect(response.status).toBe(400);
          expect(await response.json()).toEqual({ error: 'Invalid session API base path.' });
        }
        for (const pathname of ['relative', '//host/path', '/path#fragment']) {
          const response = await run.hub().requestSessionApi(created, { ...request, path: pathname });
          expect(response.status).toBe(400);
          expect(await response.json()).toEqual({ error: 'Invalid session API path.' });
        }
        const scope = await run.hub().sessionParentScope('w1');
        const improve = scope.resolve(PO_SELF_IMPROVE_CONTRACT)!;
        // P5: a reload applies what was last synced; it never spawns or waits for po sync.
        const pendingReload = improve.reload({ scope: 'session', sessionId: id });
        releaseReady();
        await expect(pendingReload).resolves.toEqual({
          installed: [],
          removed: [],
          failed: [],
        });
        expect(reloadPackages.mock.calls.filter(([, , replacement]) => !replacement?.refresh)).toEqual([
          [[], [], { mcpPlugins: [] }],
        ]);
        await improve.refresh({ sessionId: id, axes: ['profile'] });
        expect(refreshSelection).toHaveBeenCalledExactlyOnceWith(['profile']);
        const context = await vi.mocked(harnessContexts.buildHarnessContext).mock.results.at(-1)!.value;
        expect(context.cleanup).not.toHaveBeenCalled();
        if (ending === 'shutdown') await run.stop();
        else if (ending === 'runtime-failure') {
          await expect(run.hub().closeSession(id)).rejects.toThrow(`Session '${id}' shutdown failed`);
        } else
          await run
            .hub()
            .closeSession(id, ending === 'release' ? { reason: 'released', keepDormant: true } : undefined);
        expect(context.cleanup).toHaveBeenCalledOnce();
        expect(run.hub().session(id)).toBeUndefined();
        expect(dispose).toHaveBeenCalledExactlyOnceWith({
          reason: ending === 'shutdown' ? 'host_shutdown' : ending === 'release' ? 'released' : undefined,
        });
        expect(stopPresentation).toHaveBeenCalledOnce();
        expect(closeApi).toHaveBeenCalledOnce();
        expect((await run.hub().requestSessionApi(created, request)).status).toBe(404);
        if (ending !== 'shutdown') {
          expect(
            run
              .sessions()
              .list()
              .some((record) => record.sessionId === id),
          ).toBe(ending === 'release');
          await expect(improve.reload({ scope: 'session', sessionId: id })).rejects.toThrow('no longer available');
          // P5: a reload never spawns po sync, so it never reaches the sync preparation.
          expect(prepareReload).not.toHaveBeenCalled();
        }
      } finally {
        await run.stop();
      }
    },
  );
});

describe('runtime bound services', () => {
  it('displaces the host Wake removal hook when the workspace attaches the same hook then leaves', async () => {
    const db = await createTestPoDb();
    try {
      const wake = db.namespace(sanitizePluginDbPrefix('@agimon-ai/po-wake'), { ownerPackage: '@agimon-ai/po-wake' });
      const remove = vi.fn(async () => undefined);
      const stopHost = await wake.onSessionRemoved(remove);
      const stopWorkspace = await wake.onSessionRemoved(remove);
      await db.notifySessionRemoved('both');
      expect(remove).toHaveBeenCalledOnce();
      stopWorkspace();
      await db.notifySessionRemoved('host-only');
      expect(remove).toHaveBeenCalledOnce();
      expect(await db.purgeLag()).toContainEqual(
        expect.objectContaining({ prefix: sanitizePluginDbPrefix('@agimon-ai/po-wake'), pending: 1 }),
      );
      stopHost();
    } finally {
      await db.close();
    }
  });

  it('reveals a failed replacement namespace to live code-mode readers before rollback', async () => {
    const scope = await serverPlugins.PoServerScope.open('session');
    const registry = createCodemodeRegistry();
    const seen: string[][] = [];
    const stop = registry.subscribe(() => seen.push(registry.list().map(({ name }) => name)));
    const publisher = (revision: string) =>
      defineEffectServerPlugin({
        name: 'publisher',
        session: {
          contributions: {},
          roots: [
            defineRoot(
              Effect.gen(function* () {
                const candidate = yield* serverPlugins.PO_SERVER_SCOPE_CONTRACT;
                candidate.follow(PO_CODEMODE_CONTRACT, (catalog) => {
                  const registration = catalog.register('publisher', {
                    name: revision,
                    summary: revision,
                    declarations: 'declare const ' + revision + ': {};',
                    bind: () => ({}),
                  });
                  return () => registration.dispose();
                });
                if (revision === 'candidate') return yield* Effect.die(new Error('failed candidate'));
              }),
            ),
          ],
        },
      });
    try {
      await scope.bind(PO_CODEMODE_CONTRACT, registry);
      await scope.install([publisher('live')]);
      await scope.install([publisher('candidate')], { onNotice: vi.fn() });
      expect(seen).toEqual([['live'], ['live', 'candidate'], ['live']]);
    } finally {
      stop();
      await scope.dispose();
    }
  });

  it('updates workspace instructions and refuses unknown workspace or sandbox targets', async () => {
    const run = await startRuntime({ contained: true, workspaceId: 'w1' });
    try {
      await run.waitForListening();
      const api = run.serverOptions();
      await expect(api.setWorkspaceInstructions!('missing', 'text')).resolves.toEqual({
        error: 'Workspace not found.',
      });
      await expect(api.setWorkspaceSandbox!('missing', null)).resolves.toEqual({ error: 'Workspace not found.' });
      await expect(api.setWorkspaceSandbox!('w1', 'missing')).resolves.toEqual({
        error: "Sandbox provider 'missing' is not registered.",
      });
      await expect(api.setWorkspaceInstructions!('w1', 'Use this workspace')).resolves.toMatchObject({
        workspace: { id: 'w1', instructions: 'Use this workspace' },
      });
      expect(
        run
          .hub()
          .workspaces()
          .find(({ id }) => id === 'w1')?.instructions,
      ).toBe('Use this workspace');
      await expect(api.setWorkspaceInstructions!('w1', '')).resolves.toMatchObject({ workspace: { id: 'w1' } });
      expect(
        run
          .hub()
          .workspaces()
          .find(({ id }) => id === 'w1')?.instructions,
      ).toBeUndefined();
    } finally {
      await run.stop();
    }
  });

  it('exposes absent remote origin and refuses account operations in a contained host', async () => {
    const run = await startRuntime({ contained: true, workspaceId: 'w1' });
    try {
      await run.waitForListening();
      const scope = await run.hub().sessionParentScope(undefined);
      const origin = scope.resolve(PO_REMOTE_ORIGIN_CONTRACT)!;
      expect(origin.current()).toBeUndefined();
      expect(origin.revision()).toBe(0);
      // Session MCP is composed with this same origin object.
      expect(run.serverOptions().sessionMcp).toBeDefined();
      const peer = scope.resolve(PO_ROSTER_PEER_CONTRACT)!;
      await expect(peer.connect('host', 'token', {} as never)).rejects.toThrow('Account network unavailable');
      await expect(peer.accept({} as never, 'token')).rejects.toThrow('Account network unavailable');
      const vault = scope.resolve(PO_VAULT_ACCOUNT_CONTRACT)!;
      expect(vault.status()).toEqual({ backend: undefined, accountConfigured: false });
      await expect(vault.get('test', 'key')).rejects.toMatchObject({ code: 'unavailable' });
      await expect(vault.put('test', 'key', 'value')).rejects.toMatchObject({ code: 'unavailable' });
      const improve = scope.resolve(PO_SELF_IMPROVE_CONTRACT)!;
      const request = vi.spyOn(run.backgroundSync.mock.results[0]!.value, 'request');
      for (const target of ['session', 'workspace', 'host'] as const)
        await expect(improve.reload({ scope: target, sessionId: 'missing' })).rejects.toThrow('no longer available');
      expect(request).not.toHaveBeenCalled();
      await expect(improve.refresh({ sessionId: 'missing', axes: [] })).rejects.toThrow();
    } finally {
      await run.stop();
    }
  });

  it('delegates origin, roster, vault and local remote requests to the active account transport', async () => {
    const connect = vi.fn(async () => ({ linked: true }));
    const accept = vi.fn(async () => ({ accepted: true }));
    const accountCall = vi.fn(async () => ({
      ok: true,
      version: 2,
      record: { value: 'shared', revision: 1, updatedAt: 5 },
    }));
    const fetchLocal = vi.fn(async () => new Response('local'));
    let revision = 7;
    const run = await startRuntime(
      {},
      {
        remote: {
          remote: {
            publicOrigin: () => 'https://host.example',
            publicOriginRevision: () => revision,
          } as never,
          networkPeer: async () => ({ connect, accept }) as never,
          accountCall: accountCall as never,
          federationClient: { owner: () => ({ id: 'owner' }) } as never,
          fetchLocal,
        },
      },
    );
    try {
      await run.waitForListening();
      const scope = await run.hub().sessionParentScope(undefined);
      const origin = scope.resolve(PO_REMOTE_ORIGIN_CONTRACT)!;
      expect(origin.current()).toBe('https://host.example');
      expect(origin.revision()).toBe(7);
      revision = 8;
      expect(origin.revision()).toBe(8);
      expect(run.serverOptions().sessionMcp).toBeDefined();
      const peer = scope.resolve(PO_ROSTER_PEER_CONTRACT)!;
      const exchange = {} as never;
      const proof = {} as never;
      await expect(peer.connect('host', 'token', exchange)).resolves.toEqual({ linked: true });
      expect(connect).toHaveBeenCalledWith('host', 'token', exchange);
      await expect(peer.accept(proof, 'token')).resolves.toEqual({ accepted: true });
      expect(accept).toHaveBeenCalledWith(proof, 'token');
      const vault = scope.resolve(PO_VAULT_ACCOUNT_CONTRACT)!;
      expect(vault.status()).toEqual({ backend: 'account' });
      await expect(vault.get('test', 'key')).resolves.toEqual({ value: 'shared', revision: 1, updatedAt: 5 });
      expect(accountCall).toHaveBeenCalledWith('vault.get', { version: 2, namespace: 'test', key: 'key' });
      const request = new Request('https://host.example/local');
      const response = await scope.resolve(serverPlugins.PO_REMOTE_GATEWAY_CONTRACT)!.fetch(request);
      expect(await response.text()).toBe('local');
      expect(fetchLocal).toHaveBeenCalledWith(request);
      const options = run.remote.mock.calls[0]![0];
      expect(options.reservedPorts!()).toEqual([0]);
      options.onStateChanged?.();
      options.onDeviceDropped?.('missing');
      expect(options.bundleTrust?.()).toBeUndefined();
      expect(options.attestHost?.({} as never)).toBeUndefined();
    } finally {
      await run.stop();
    }
  });
});

it('releases 100 restored sessions and leaves all dormant on the next restart', async () => {
  // Keep the real package loader and scope disposal, substituting local generated entries for live builds.
  const load = serverPlugins.loadServerPackages;
  const entries = ['po-codemode', 'po-infinite-canvas', 'po-profile'].map((name) => {
    const url = new URL('../../../../foundations/' + name + '/generated/server.ts', import.meta.url).href;
    const packageName = '@agimon-ai/' + name;
    return {
      packageName,
      url,
      module: packageName,
      entry: packageName,
      scopes: ['host', 'workspace', 'session'] as const,
      required: true,
      owners: [{ preset: 'minimal', layer: 'default' }],
    };
  });
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'restart-')));
  const ids = Array.from({ length: 100 }, (_, i) => 'restored-' + i);
  const notices: string[] = [];
  const activated: string[][] = [];
  try {
    for (const first of [true, false]) {
      const create = releases.createIdleRelease;
      let idle!: releases.IdleRelease;
      vi.spyOn(releases, 'createIdleRelease').mockImplementation(
        (options) =>
          (idle = create({
            ...options,
            afterMs: releases.IDLE_RELEASE_AFTER_MS,
            now: () => Date.now() + releases.IDLE_RELEASE_AFTER_MS,
          })),
      );
      const warn = vi.spyOn(console, 'warn');
      const error = vi.spyOn(console, 'error');
      let directory = '';
      const run = await startRuntime(
        {},
        {
          root,
          notice: (message) => notices.push(message),
          prepare: async (_, dir, seed) => {
            directory = dir;
            if (!first) return;
            await (await createWorkspaceRegistryAsync({ directory })).add({ id: 'w', root });
            for (const sessionId of ids)
              seed.push({
                sessionId,
                workspaceId: 'w',
                cwd: root,
                name: sessionId,
                createdAt: new Date().toISOString(),
              });
            await writeRecycleFile(directory, ids, { kind: 'live' });
          },
          onHub() {
            vi.mocked(serverPlugins.loadServerPackages).mockImplementation(async (scope, options) => {
              const bundle = await load(scope, {
                ...options,
                preset: 'minimal',
                activeLayers: ['default'],
                entries,
                trustedStorageSources: new Map(entries.map((e) => [e.packageName, e])),
                importer: (url) => import(url),
              });
              if (scope !== 'host') return bundle;
              const db = await loadSandboxDatabase();
              return { entries: [...db.entries, ...bundle.entries], packages: [...db.packages, ...bundle.packages] };
            });
          },
          liveHost: async (options) =>
            ({
              runtime: {
                sessionId: options.sessionId,
                exited: new Promise(() => undefined),
                readSessionMetadata: async () => ({}),
                customSnapshot: async () => ({ available: false }),
                readResumeStatistics: async () => ({ messageCount: 0 }),
                session: { snapshot: async () => ({ groups: [] }) },
                runAtToolBoundary: async (operation: () => Promise<unknown>) => operation(),
                readState: async () => ({ isStreaming: false, isCompacting: false }),
              },
              preparePackages: async (scope: serverPlugins.PoServerScope) => {
                const subscribe = () => () => undefined;
                const register = () => ({ dispose() {} });
                await scope.bind(PoHeadlessHost, {
                  context: {
                    environment: options.environment,
                    repoRoot: root,
                    cwd: root,
                    sessionId: options.sessionId,
                    selection: { preset: 'minimal', activeLayers: ['default'], state: { mode: [] }, domains: [] },
                  },
                  inspectCapabilities: () => ({ ready: false }),
                  isSourceActive: () => true,
                  forOwner() {
                    return this;
                  },
                  registerInitialSelectionResolver: subscribe,
                  subscribeSelection: subscribe,
                  registerResource: register,
                  registerCommand: register,
                  registerHook: register,
                  registerActivity: register,
                  registerTool: register,
                } as never);
              },
              activatePackages: async (names: readonly string[]) => {
                activated.push([...names]);
              },
              runIfIdle: async (run: () => void) => run(),
              canDispatch: () => true,
              onPresentationFrame: () => () => {},
              dispose: vi.fn(),
            }) as unknown as HeadlessSessionHost,
        },
      );
      try {
        await run.waitForListening();
        if (first) await vi.waitFor(() => expect(run.hub().snapshot()).toHaveLength(100), { timeout: 60000 });
        else
          await vi.waitFor(
            async () => expect(await readRecycleState(directory)).toMatchObject({ kind: 'live', sessionIds: [] }),
            { timeout: 60000 },
          );
        expect(run.hub().snapshot(), notices.slice(-4).join('\n')).toHaveLength(first ? 100 : 0);
        if (first) {
          expect(activated).toHaveLength(100);
          for (const names of activated)
            expect(names).toEqual(expect.arrayContaining(entries.map((e) => e.packageName)));
          await idle.sweep();
          for (const id of ids) expect(run.hub().lifecycle.snapshot(id)?.state).toBe('dormant');
        } else expect(run.sessionHostOptions).toHaveLength(0);
        expect(run.hub().snapshot()).toHaveLength(0);
        expect(
          run
            .sessions()
            .list()
            .map((record) => record.sessionId)
            .sort(),
        ).toEqual([...ids].sort());
      } finally {
        await run.stop();
        notices.push(...[...warn.mock.calls, ...error.mock.calls].map((args) => args.join(' ')));
        vi.restoreAllMocks();
      }
    }
    expect(
      notices.filter((message) => /Host activation ended|cleanup|did not dispose|dispos.*fail/i.test(message)),
    ).toEqual([]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 150000);

describe('host session restart lifecycle', () => {
  it('keeps a failed restart revivable and preserves its execution intent', async () => {
    const run = await startRuntime(
      { contained: true, workspaceId: 'w1' },
      {
        prepare: async (root, _directory, seed) => {
          seed.push({
            sessionId: 'saved',
            workspaceId: 'w1',
            cwd: root,
            name: 'Saved',
            createdAt: new Date().toISOString(),
          });
        },
      },
    );
    try {
      await run.waitForListening();
      const close = vi.spyOn(run.hub(), 'closeSession').mockImplementation(async () => {
        await run.sessions().remove('saved');
      });
      const restarting = run.serverOptions().restartSession!({
        id: 'saved',
        workspaceId: 'w1',
        cwd: run.root,
        name: 'Saved',
        parentSessionId: 'parent',
        sessionProvenance: 'workflow',
        interaction: 'unattended',
      } as never);
      const failed = expect(restarting).rejects.toThrow('launch session not started');
      await run.waitForHosts();
      expect(close).toHaveBeenCalledExactlyOnceWith('saved');
      expect(run.sessionHostOptions[0]).toMatchObject({
        sessionId: 'saved',
        workspaceId: 'w1',
        parentSessionId: 'parent',
        sessionProvenance: 'workflow',
        interaction: 'unattended',
      });
      expect(run.sessions().list()).toEqual([]);
      run.releaseCreate();
      await failed;
      expect(run.sessions().list()).toContainEqual(expect.objectContaining({ sessionId: 'saved', name: 'Saved' }));
    } finally {
      await run.stop();
    }
  });

  it('persists dormant groups and refuses transcripts outside their recorded workspace', async () => {
    const run = await startRuntime({ contained: true, workspaceId: 'w1' });
    try {
      await run.waitForListening();
      const api = run.serverOptions();
      const record = {
        sessionId: 'dormant',
        workspaceId: 'w1',
        cwd: run.root,
        name: 'Dormant',
        createdAt: new Date().toISOString(),
      };
      const groups = ['Inbox', 'Later'];
      await api.setDormantGroups!(record, groups);
      const saved = api.dormantSessions!().find((entry) => entry.sessionId === record.sessionId)!;
      expect(saved).toBeDefined();
      await expect(api.readDormantSidebar!(saved, () => true)).rejects.toThrow('Saved workspace unavailable.');
      expect(sessionHistory.readResumeMetadata).not.toHaveBeenCalled();
      groups.push('Not saved');
      const bot = { ...record, sessionId: 'bot', bot: {}, botRevision: 1 };
      await api.setDormantGroups!(bot, []);
      await api.setDormantAssistant!(bot, { wakePeriodMs: 900_000 }, 2);
      expect(run.sessions().list()).toContainEqual({
        generation: expect.any(Number),
        revision: expect.any(Number),
        ...bot,
        groups: [],
        bot: { wakePeriodMs: 900_000 },
        botRevision: 2,
      });
      await api.setDormantAssistant!(
        { ...bot, bot: { wakePeriodMs: 900_000 }, botRevision: 2 },
        { wakeMinPeriodMs: 900_000, wakeMaxPeriodMs: 3_600_000 },
        3,
      );
      expect(run.sessions().list()).toContainEqual({
        generation: expect.any(Number),
        revision: expect.any(Number),
        ...bot,
        groups: [],
        bot: { wakeMinPeriodMs: 900_000, wakeMaxPeriodMs: 3_600_000 },
        botRevision: 3,
      });
      await expect(api.setDormantAssistant!(bot, {}, 2)).rejects.toThrow('changed');
      await expect(api.setDormantAssistant!(record, {}, 1)).rejects.toThrow('changed');
      expect(run.sessions().list()).toContainEqual({
        generation: expect.any(Number),
        revision: expect.any(Number),
        ...record,
        groups: ['Inbox', 'Later'],
      });
      expect(api.isSessionPersisted!('dormant', run.root)).toBe(true);
      expect(api.isSessionPersisted!('dormant', path.join(run.root, 'other'))).toBe(false);
      await expect(api.readDormantTranscript!({ ...record, workspaceId: 'missing' }, {}, {} as never)).rejects.toThrow(
        'Saved transcript unavailable.',
      );
      await expect(
        api.readDormantTranscript!({ ...record, groupingRoot: path.join(run.root, 'other') }, {}, {} as never),
      ).rejects.toThrow('Saved transcript unavailable.');
      await expect(
        api.readDormantTranscript!({ ...record, repoRoot: path.join(run.root, 'other') }, {}, {} as never),
      ).rejects.toThrow('Saved transcript checkout has changed.');
    } finally {
      await run.stop();
    }
  });

  it('rejects unavailable session targets without closing a live session', async () => {
    const run = await startRuntime({ contained: true, workspaceId: 'w1' });
    try {
      await run.waitForListening();
      const api = run.serverOptions();
      const close = vi.spyOn(run.hub(), 'closeSession');
      const missing = { id: 'live', workspaceId: 'missing', cwd: run.root } as never;
      await expect(api.restartSession!(missing)).rejects.toThrow('Session workspace not found.');
      await expect(api.resumeSession!(missing, 'saved')).rejects.toThrow('Session workspace not found.');
      await expect(api.sessionHistory!(missing)).rejects.toThrow('Session workspace not found.');
      const local = { id: 'live', workspaceId: 'w1', cwd: run.root } as never;
      await expect(api.resumeSession!(local, 'absent')).rejects.toThrow('Saved Pi 1.0 session not found');
      await expect(api.resumeWorkspaceSession!('w1', 'absent')).rejects.toThrow('Saved Pi 1.0 session not found');
      await expect(api.sessionHistory!(local)).resolves.toEqual([]);
      await expect(api.workspaceHistory!('w1')).resolves.toEqual([]);
      expect(api.isSessionPersisted!('live', run.root)).toBe(false);
      expect(api.removedSessions).toBeUndefined();
      expect(api.restoreRemovedSession).toBeUndefined();
      expect(close).not.toHaveBeenCalled();
      expect(run.sessionHostOptions).toEqual([]);
    } finally {
      await run.stop();
    }
  });

  it('forwards release intent and overrides it during host shutdown', async () => {
    const closeSession = vi.fn(async () => undefined);
    const session = { runtime: { sessionId: 'one' } };
    vi.spyOn(sessionManagers, 'createHeadlessSessionManager').mockReturnValue({
      sessions: () => [session],
      get: () => undefined,
      closeSession,
    } as never);
    let manager: hubs.HeadlessHubOptions['manager'];
    const run = await startRuntime(
      {},
      {
        onHub: (options) => {
          manager = options.manager;
        },
      },
    );
    try {
      await run.waitForListening();
      await manager!.closeSession('one', { reason: 'released', keepDormant: true });
      expect(closeSession).toHaveBeenLastCalledWith('one', { reason: 'released' });
      await manager!.closeSession('one');
      expect(closeSession).toHaveBeenLastCalledWith('one', { reason: undefined });
    } finally {
      await run.stop();
    }
    expect(closeSession).toHaveBeenLastCalledWith('one', { reason: 'host_shutdown' });
  });

  it.each([false, true])('waits for readiness before automatic revival (blocked: %s)', async (blocked) => {
    let revival: Promise<unknown> | undefined;
    let settled = false;
    let options: hubs.HeadlessHubOptions;
    const run = await startRuntime(
      {},
      {
        prepare: async (_root, directory) => {
          if (blocked)
            await writeRecycleFile(directory, ['saved'], {
              kind: 'live',
              crashRestores: [Date.now(), Date.now()],
            });
        },
        onHub: (value) => {
          options = value;
          revival = value.reviveSession!('missing', { automatic: true });
          void revival.then(() => {
            settled = true;
          });
        },
        listen: async () => {
          await Promise.resolve();
          expect(settled).toBe(false);
        },
      },
    );
    try {
      await run.waitForListening();
      await expect(revival).resolves.toBe(blocked ? 'paused' : 'not_found');
      if (blocked)
        expect(run.hub().lifecycle.snapshot('missing')).toMatchObject({
          state: 'paused',
          attemptId: 0,
          reason: 'crash_limit',
        });
      else expect(run.hub().lifecycle.snapshot('missing')).toBeUndefined();
      await expect(options!.reviveSession!('missing')).rejects.toThrow('no saved record');
    } finally {
      await run.stop();
    }
  });

  it.each(['wake', 'history', 'cancel', 'changed', 'automatic', 'automatic-cancel', 'provider', 'overlap'] as const)(
    'restores only the saved remote profile during %s',
    async (scenario) => {
      const build = harnessContexts.buildHarnessContext;
      let options!: hubs.HeadlessHubOptions;
      const run = await startRuntime(
        {},
        {
          prepare: async (root, directory, seed) => {
            await (await createWorkspaceRegistryAsync({ directory })).add({ id: 'w', root });
            seed.push({
              sessionId: 'saved',
              workspaceId: 'w',
              cwd: root,
              name: 'Saved',
              createdAt: '2026-01-01T00:00:00Z',
              ...(scenario === 'changed'
                ? {
                    appliedProfile: {
                      name: 'writer',
                      origin: 'plugin' as const,
                      sourceId: 'original',
                      bindingKey: null,
                    },
                  }
                : {}),
            });
          },
          onHub: (value) => {
            options = value;
          },
        },
      );
      try {
        await run.waitForListening();
        vi.mocked(harnessContexts.buildHarnessContext).mockImplementation(build);
        vi.mocked(sessionHistory.readResumeMetadata).mockResolvedValue({
          origin: {},
          selection: { preset: 'minimal', domains: [], requestedProfile: 'writer' },
        });
        vi.spyOn(history, 'listSavedSessionRecords').mockResolvedValue([
          {
            summary: { id: 'saved', name: 'Saved', updatedAt: new Date().toISOString(), messageCount: 1 },
            execution: { cwd: run.root, repoRoot: run.root, workspaceId: 'w', groupingRoot: run.root },
          },
        ] as never);
        const scope = await run.hub().sessionParentScope(undefined);
        const sources = createProfileSources();
        let signalReady!: () => void;
        const started = new Promise<void>((resolve) => {
          signalReady = resolve;
        });
        const ready = vi.fn(async () => signalReady());
        const defaultProfile = vi.fn(async () => 'other');
        sources.register('empty', { list: () => [], ready, defaultProfile });
        const stops: Array<ReturnType<typeof vi.fn>> = [];
        const bind = (registry: typeof sources) => {
          const watch = registry.watchReady!.bind(registry);
          vi.spyOn(registry, 'watchReady').mockImplementation((scope, signal, check) => {
            const stop = vi.fn(watch(scope, signal, check));
            stops.push(stop);
            return stop;
          });
          return scope.bind(PROFILE_SOURCES_CONTRACT, registry);
        };
        let withdraw = await bind(sources);
        const publish = () =>
          sources.register('remote', {
            list: () => [
              { name: 'writer', source: 'remote', files: { 'profile.md': 'Title: Writer' }, env: { REGION: 'writer' } },
            ],
          });
        const wake = () =>
          scenario === 'history'
            ? run.serverOptions().resumeWorkspaceSession!('w', 'saved')
            : options.reviveSession!('saved');
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        const automatic = scenario === 'automatic' || scenario === 'automatic-cancel';
        const waking = (automatic ? options.reviveSession!('saved', { automatic: true }) : wake()).catch(
          (error: unknown) => error,
        );
        await started;
        if (automatic) {
          for (let i = 0; i < 2; i++) {
            await vi.advanceTimersByTimeAsync(4000);
            await withdraw();
            withdraw = await bind(createProfileSources());
          }
          await vi.advanceTimersByTimeAsync(1999);
          expect(stops).toHaveLength(3);
          expect(stops[2]).not.toHaveBeenCalled();
          if (scenario === 'automatic-cancel') {
            await run.hub().closeSession('saved', { keepDormant: true });
            expect(await waking).toBeInstanceOf(Error);
          } else {
            await vi.advanceTimersByTimeAsync(1);
            expect(await waking).toBe('paused');
            expect(await options.reviveSession!('saved', { automatic: true })).toBe('paused');
          }
          for (const stop of stops) expect(stop).toHaveBeenCalledOnce();
          expect(run.sessionHostOptions).toHaveLength(0);
          expect(run.hub().create).not.toHaveBeenCalled();
          return;
        }
        if (scenario === 'overlap') {
          const strict = options.reviveSession!('saved', { automatic: true }).catch((error: unknown) => error);
          vi.mocked(run.hub().create).mockResolvedValueOnce({
            id: 'saved',
            workspaceId: 'w',
            cwd: run.root,
            name: 'Saved',
            createdAt: '2026-01-01T00:00:00Z',
          } as never);
          await vi.advanceTimersByTimeAsync(10_000);
          expect(await waking).toBeUndefined();
          expect(await strict).toMatchObject({ code: 'timeout' });
          expect(run.hub().create).toHaveBeenCalledOnce();
          return;
        }
        if (scenario === 'cancel') {
          await run.hub().closeSession('saved', { keepDormant: true });
          expect(await waking).toBeInstanceOf(Error);
          expect(run.sessionHostOptions).toHaveLength(0);
          return;
        }
        if (scenario === 'changed' || scenario === 'provider') {
          const failure = Object.assign(new Error('provider failed'), { lifecycleReason: 'provider_not_ready' });
          vi.mocked(run.hub().create).mockRejectedValueOnce(failure);
          publish();
          if (scenario === 'changed') {
            expect(await waking).toMatchObject({ code: 'profile-changed' });
            expect(run.hub().create).not.toHaveBeenCalled();
          } else {
            expect(await waking).toBe(failure);
            expect(vi.mocked(harnessContexts.buildHarnessContext).mock.calls.at(-1)?.[2]?.outcome).toMatchObject({
              required: true,
              resolvedProfile: 'writer',
            });
          }
          return;
        }
        const joined = wake().catch((error: unknown) => error);
        await vi.advanceTimersByTimeAsync(9999);
        expect(run.sessionHostOptions).toHaveLength(0);
        if (scenario === 'history') publish();
        else await vi.advanceTimersByTimeAsync(1);
        await run.waitForHosts();
        const host = run.sessionHostOptions[0]!;
        expect(host.requestedProfile).toBe('writer');
        expect(host.selection.profile).toBe(scenario === 'history' ? 'writer' : undefined);
        expect(host.environment.REGION).toBe(host.selection.profile);
        expect(defaultProfile).not.toHaveBeenCalled();
        expect(ready).toHaveBeenCalledOnce();
        expect(sessionHistory.readResumeMetadata).toHaveBeenCalledOnce();
        if (scenario === 'wake') {
          expect(host.environment.PO_PERSONA_FILE).toBeUndefined();
          expect(host.environment.PO_PROFILE).toBeUndefined();
          const outcome = vi.mocked(harnessContexts.buildHarnessContext).mock.calls.at(-1)?.[2]?.outcome;
          expect(outcome?.required).toBeUndefined();
          expect(outcome?.warning).toEqual({ code: 'timeout', requested: 'writer' });
          publish();
          expect(host.selection.profile).toBeUndefined();
        }
        run.releaseCreate();
        expect(await joined).toBe(await waking);
        if (scenario === 'wake') {
          await expect(wake()).rejects.toThrow('launch session not started');
          expect(run.sessionHostOptions[1]?.selection.profile).toBe('writer');
        }
      } finally {
        vi.useRealTimers();
        await run.stop();
      }
    },
  );

  it.each(['failure', 'close', 'shutdown'] as const)(
    'projects authority recovery payloads and joins Wake during %s',
    async (outcome) => {
      let options!: hubs.HeadlessHubOptions;
      const checkpoints = vi.spyOn(backgroundSyncs, 'createSyncCheckpoints');
      const run = await startRuntime(
        {},
        {
          prepare: async (root, directory, seed) => {
            await (await createWorkspaceRegistryAsync({ directory })).add({ id: 'w', root });
            seed.push({
              sessionId: 'saved',
              workspaceId: 'w',
              cwd: root,
              name: 'Saved',
              createdAt: '2026-01-01T00:00:00Z',
            });
          },
          onHub: (value) => {
            options = value;
          },
        },
      );
      try {
        await run.waitForListening();
        const check = vi.spyOn(checkpoints.mock.results[0]!.value, 'check');
        const publish = vi.spyOn(run.hub().directEvents, 'publish');
        const waking = options.reviveSession!('saved').catch((error: unknown) => error);
        await run.waitForHosts();
        // The remembered workspace may still need initial admission after listen.
        expect(check.mock.calls.length).toBeLessThanOrEqual(1);
        for (const [scope] of check.mock.calls)
          expect(scope).toHaveProperty('label', expect.stringMatching(/^Workspace /u));
        const joined = options.reviveSession!('saved').catch((error: unknown) => error);
        const attempt = run.hub().lifecycle.snapshot('saved')!;
        expect(attempt).toMatchObject({ state: 'opening', trigger: 'wake' });
        expect(run.hub().session('saved')).toBeUndefined();
        if (outcome === 'close') await run.hub().closeSession('saved', { keepDormant: true });
        if (outcome === 'shutdown') await run.stop();
        else run.releaseCreate();
        expect(await joined).toBe(await waking);
        expect(run.sessionHostOptions).toHaveLength(1);
        const events = publish.mock.calls
          .filter(([name]) => name === 'po/session/recovery')
          .map(([, sessionId, payload]) => ({ sessionId, payload }));
        expect(events).toEqual(
          (outcome === 'failure' ? ['opening', 'failed'] : ['opening', 'stopping', 'dormant']).map((phase) => ({
            sessionId: 'saved',
            payload: {
              attemptId: attempt.attemptId,
              trigger: 'wake',
              phase,
              reason: phase === 'failed' ? 'open_failed' : undefined,
            },
          })),
        );
      } finally {
        await run.stop();
      }
    },
  );

  it('retries automatic recovery after its own deadline even when startup wraps the abort', async () => {
    let options!: hubs.HeadlessHubOptions;
    const run = await startRuntime(
      {},
      {
        prepare: async (root, directory, seed) => {
          await (await createWorkspaceRegistryAsync({ directory })).add({ id: 'w', root });
          seed.push({
            sessionId: 'saved',
            workspaceId: 'w',
            cwd: root,
            name: 'Saved',
            createdAt: '2026-01-01T00:00:00Z',
          });
        },
        onHub: (value) => {
          options = value;
        },
      },
    );
    try {
      await run.waitForListening();
      vi.useFakeTimers();
      const create = vi
        .mocked(run.hub().create)
        .mockImplementationOnce(async ({ startupSignal }) => {
          await new Promise<void>((resolve) =>
            startupSignal!.addEventListener('abort', () => resolve(), { once: true }),
          );
          throw new DOMException('Aborted', 'AbortError');
        })
        .mockRejectedValueOnce(new Error('terminal'));
      const expired = expect(options.reviveSession!('saved', { automatic: true })).rejects.toMatchObject({
        lifecycleReason: 'recovery_timeout',
      });
      await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(1));
      await vi.advanceTimersByTimeAsync(60_000);
      await expired;
      expect(run.hub().lifecycle.snapshot('saved')).toMatchObject({ state: 'failed', reason: 'recovery_timeout' });
      await vi.advanceTimersByTimeAsync(1_000);
      await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(2));
      expect(run.hub().lifecycle.snapshot('saved')?.trigger).toBe('retry');
    } finally {
      vi.useRealTimers();
      await run.stop();
    }
  });

  it('retries profile drift three times with backoff before pausing and allowing manual Wake', async () => {
    let options!: hubs.HeadlessHubOptions;
    const run = await startRuntime(
      {},
      {
        prepare: async (root, directory, seed) => {
          await (await createWorkspaceRegistryAsync({ directory })).add({ id: 'w', root });
          seed.push({
            sessionId: 'saved',
            workspaceId: 'w',
            cwd: root,
            name: 'Saved',
            createdAt: '2026-01-01T00:00:00Z',
          });
        },
        onHub: (value) => {
          options = value;
        },
      },
    );
    try {
      await run.waitForListening();
      vi.useFakeTimers();
      const failure = Object.assign(new Error('changed'), { lifecycleReason: 'profile_changed' });
      const create = vi.mocked(run.hub().create).mockRejectedValue(failure);
      await expect(options.reviveSession!('saved', { automatic: true })).rejects.toBe(failure);
      for (const [index, delay] of [1_000, 2_000, 4_000].entries()) {
        await vi.advanceTimersByTimeAsync(delay - 1);
        expect(create).toHaveBeenCalledTimes(index + 1);
        await vi.advanceTimersByTimeAsync(1);
        await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(index + 2));
        await vi.waitFor(() =>
          expect(run.hub().lifecycle.snapshot('saved')?.state).toBe(index === 2 ? 'paused' : 'failed'),
        );
      }
      await vi.advanceTimersByTimeAsync(60_000);
      expect(await options.reviveSession!('saved', { automatic: true })).toBe('paused');
      expect(run.hub().lifecycle.snapshot('saved')).toMatchObject({ state: 'paused', reason: 'profile_changed' });
      expect(create).toHaveBeenCalledTimes(4);
      await expect(options.reviveSession!('saved')).rejects.toBe(failure);
      expect(create).toHaveBeenCalledTimes(5);
    } finally {
      vi.useRealTimers();
      await run.stop();
    }
  });

  it('bounds automatic dependency retries and lets manual Wake cancel the queued retry', async () => {
    let options!: hubs.HeadlessHubOptions;
    const run = await startRuntime(
      {},
      {
        prepare: async (root, directory, seed) => {
          await (await createWorkspaceRegistryAsync({ directory })).add({ id: 'w', root });
          seed.push({
            sessionId: 'saved',
            workspaceId: 'w',
            cwd: root,
            name: 'Saved',
            createdAt: '2026-01-01T00:00:00Z',
          });
        },
        onHub: (value) => {
          options = value;
        },
      },
    );
    try {
      await run.waitForListening();
      vi.useFakeTimers();
      const failure = Object.assign(new Error('private provider details'), { lifecycleReason: 'provider_not_ready' });
      const create = vi.mocked(run.hub().create).mockRejectedValue(failure);
      await expect(options.reviveSession!('saved', { automatic: true })).rejects.toBe(failure);
      for (let retry = 0; retry < 15; retry++) {
        await vi.advanceTimersByTimeAsync(Math.min(1_000 * 2 ** retry, 30_000));
        await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(retry + 2));
        await vi.waitFor(() => expect(run.hub().lifecycle.snapshot('saved')?.state).toBe('failed'));
      }
      await vi.advanceTimersByTimeAsync(60_000);
      expect(create).toHaveBeenCalledTimes(16);
      expect(run.hub().lifecycle.snapshot('saved')).toMatchObject({ reason: 'provider_not_ready', trigger: 'retry' });
      await expect(options.reviveSession!('saved', { automatic: true })).rejects.toBe(failure);
      // Wake cancels the queued automatic timer and remains retryable after the budget was exhausted.
      create.mockRejectedValueOnce(new Error('terminal'));
      await expect(options.reviveSession!('saved')).rejects.toThrow('terminal');
      await vi.advanceTimersByTimeAsync(60_000);
      expect(create).toHaveBeenCalledTimes(18);
      expect(run.hub().lifecycle.snapshot('saved')).toMatchObject({ state: 'failed', trigger: 'wake' });
    } finally {
      vi.useRealTimers();
      await run.stop();
    }
  });

  it.each(['failure', 'shutdown'] as const)(
    'holds recycle and joins Wake before live publication (%s)',
    async (outcome) => {
      let options!: hubs.HeadlessHubOptions;
      let idle!: idleRestarts.IdleRestartOptions;
      const originalIdleRestart = idleRestarts.createIdleRestart;
      vi.spyOn(idleRestarts, 'createIdleRestart').mockImplementation((value) => {
        idle = value;
        return originalIdleRestart(value);
      });
      const run = await startRuntime(
        {},
        {
          prepare: async (root, directory, seed) => {
            await (await createWorkspaceRegistryAsync({ directory })).add({ id: 'w', root });
            seed.push({
              sessionId: 'saved',
              workspaceId: 'w',
              cwd: root,
              name: 'Saved',
              createdAt: '2026-01-01T00:00:00Z',
            });
          },
          onHub: (value) => {
            options = value;
          },
        },
      );
      let release!: () => void;
      const admitted = new Promise<void>((resolve) => {
        release = resolve;
      });
      try {
        await run.waitForListening();
        const ready = Promise.withResolvers<void>();
        const create = vi.mocked(run.hub().create).mockImplementation(async (hostOptions, attempt) => {
          run.hub().lifecycle.transition(hostOptions.sessionId, attempt!.id, 'ready');
          ready.resolve();
          await admitted;
          throw new Error('publication failed');
        });
        const waking = options.reviveSession!('saved').catch((error: unknown) => error);
        await ready.promise;
        expect(run.hub().lifecycle.snapshot('saved')?.state).toBe('ready');
        expect(run.hub().session('saved')).toBeUndefined();
        const joined = options.reviveSession!('saved').catch((error: unknown) => error);
        expect(await idle.busy(new AbortController().signal)).toBe(true);
        const close = vi.spyOn(run.hub(), 'closeSession');
        const stopping = outcome === 'shutdown' ? run.stop() : undefined;
        if (stopping !== undefined)
          await vi.waitFor(() => expect(close).toHaveBeenCalledWith('saved', { keepDormant: true }));
        release();
        expect(await joined).toBe(await waking);
        await stopping;
        expect(create).toHaveBeenCalledOnce();
        expect(run.hub().lifecycle.snapshot('saved')?.state).toBe(outcome === 'failure' ? 'failed' : 'dormant');
      } finally {
        release();
        await run.stop();
      }
    },
  );

  it('reports automatic revival success and preserves manual Wake results', async () => {
    vi.spyOn(sessionManagers, 'createHeadlessSessionManager').mockReturnValue({
      sessions: () => [],
      get: () => ({ runtime: { sessionId: 'saved' } }),
    } as never);
    let options: hubs.HeadlessHubOptions;
    const run = await startRuntime(
      {},
      {
        prepare: async (root, _directory, seed) => {
          seed.push({
            sessionId: 'saved',
            workspaceId: 'w',
            cwd: root,
            name: 'Saved',
            createdAt: new Date().toISOString(),
          });
        },
        onHub: (value) => {
          options = value;
        },
      },
    );
    try {
      await run.waitForListening();
      await expect(options!.reviveSession!('saved', { automatic: true })).resolves.toBe('revived');
      await expect(options!.reviveSession!('saved')).resolves.toBeUndefined();
    } finally {
      await run.stop();
    }
  });

  it.each([1, 2])('automatically opens a saved assistant after %i workspace admission failures', async (failures) => {
    let directory = '';
    const run = await startRuntime(
      {},
      {
        workspaceLoadFailures: failures,
        prepare: async (root, serverDirectory, seed) => {
          directory = serverDirectory;
          await (await createWorkspaceRegistryAsync({ directory })).add({ id: 'w', root });
          seed.push({
            sessionId: 'saved',
            workspaceId: 'w',
            cwd: root,
            groupingRoot: root,
            name: 'Saved',
            createdAt: '2026-01-01T00:00:00Z',
            bot: {},
          });
          await writeRecycleFile(directory, ['saved']);
        },
        listen: async () => {
          vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        },
      },
    );
    try {
      await run.waitForListening();
      if (failures === 2) {
        // Observe the failure and its async disk write without advancing the retry clock.
        await expect.poll(() => run.hub().lifecycle.snapshot('saved')?.state).toBe('failed');
        await expect.poll(async () => (await readRecycleState(directory))?.sessionIds).toContain('saved');
        await vi.advanceTimersByTimeAsync(1_000);
      }
      await run.waitForHosts();
      expect(run.sessionHostOptions[0]?.sessionId).toBe('saved');
      await expect.poll(async () => (await readRecycleState(directory))?.sessionIds).toContain('saved');
    } finally {
      vi.useRealTimers();
      await run.stop();
    }
  });

  it.each([true, false])(
    'reports directory readiness only after a complete registry read (complete: %s)',
    async (complete) => {
      let options!: hubs.HeadlessHubOptions;
      const run = await startRuntime(
        {},
        {
          incompleteRegistry: !complete,
          prepare: async (root, directory) => {
            await (await createWorkspaceRegistryAsync({ directory })).add({ id: 'w', root });
          },
          onHub: (value) => {
            options = value;
          },
        },
      );
      try {
        await run.waitForListening();
        // Drain startup before asserting the negative case: readiness starts false even for a healthy registry.
        if (!complete) {
          run.abort();
          await run.settled;
        }
        await expect.poll(() => options.directoryReady!('w')).toBe(complete);
      } finally {
        await run.stop();
      }
    },
  );

  it('prioritizes required workspaces and keeps slow workspace waiters out of automatic permits', async () => {
    let releaseSlow!: () => void;
    let releaseUnrelated!: () => void;
    const stalled = new Promise<void>((resolve) => {
      releaseSlow = resolve;
    });
    const unrelated = new Promise<void>((resolve) => {
      releaseUnrelated = resolve;
    });
    const started: string[] = [];
    let active = 0;
    let peak = 0;
    const resolve = workspaceAdmissions.resolveWorkspaceAdmission;
    vi.spyOn(workspaceAdmissions, 'resolveWorkspaceAdmission').mockImplementation(async (...args) => {
      const id = args[2].workspaceId;
      if (id) started.push(id);
      peak = Math.max(peak, ++active);
      try {
        if (id === 'slow') await stalled;
        if (id === 'unrelated') await unrelated;
        return await resolve(...args);
      } finally {
        active--;
      }
    });
    const run = await startRuntime(
      {},
      {
        prepare: async (root, directory, seed) => {
          const registry = await createWorkspaceRegistryAsync({ directory });
          for (const id of ['unrelated', 'ordinary', 'slow', 'healthy', 'another']) {
            const cwd = path.join(root, id);
            fs.mkdirSync(cwd);
            await registry.add({ id, root: cwd });
            if (id === 'unrelated') continue;
            for (const sessionId of id === 'slow' ? ['one', 'two', 'three'] : [id]) {
              seed.push({
                sessionId,
                workspaceId: id,
                cwd,
                name: sessionId,
                createdAt: '2026-01-01T00:00:00Z',
                ...(id === 'ordinary' ? {} : { bot: {} }),
              });
            }
          }
          await writeRecycleFile(directory, ['ordinary', 'healthy', 'another', 'one', 'two', 'three']);
        },
      },
    );
    try {
      await run.waitForListening();
      const opened = () => run.sessionHostOptions.map(({ sessionId }) => sessionId);
      await expect.poll(() => opened().toSorted(), { timeout: 10000 }).toEqual(['another', 'healthy']);
      await expect.poll(() => started, { timeout: 10000 }).toContain('unrelated');
      expect(started.slice(0, 3).toSorted()).toEqual(['another', 'healthy', 'slow']);
      expect(started.slice(3)).toEqual(['ordinary', 'unrelated']);
      expect(peak).toBe(2);
      releaseSlow();
      expect(opened()).toHaveLength(2);
      expect(opened()).not.toContain('ordinary');
      run.releaseCreate();
      await expect.poll(() => opened()[5], { timeout: 10000 }).toBe('ordinary');
    } finally {
      releaseSlow();
      releaseUnrelated();
      await run.stop();
    }
  });

  it('opens assistants before recycled sessions and does not retry invalid workspace identities', async () => {
    let directory = '';
    let list!: MockInstance;
    const run = await startRuntime(
      {},
      {
        onHub: ({ platform }) => {
          list = vi.spyOn(platform.sessions, 'list');
        },
        prepare: async (root, serverDirectory, seed) => {
          directory = serverDirectory;
          await (await createWorkspaceRegistryAsync({ directory })).add({ id: 'w', root });
          const base = {
            workspaceId: 'w',
            cwd: root,
            groupingRoot: root,
            name: 'Saved',
            createdAt: '2026-01-01T00:00:00Z',
          };
          seed.push({ ...base, sessionId: 'missing', workspaceId: 'unknown', bot: {} });
          seed.push({ ...base, sessionId: 'mismatch', groupingRoot: path.join(root, 'other'), bot: {} });
          seed.push({ ...base, sessionId: 'ordinary' });
          seed.push({ ...base, sessionId: 'bot', bot: {} });
          seed.push({ ...base, sessionId: 'second', bot: {} });
          await writeRecycleFile(directory, ['ordinary', 'bot', 'second', 'missing', 'mismatch']);
        },
      },
    );
    const metadata = vi.mocked(sessionHistory.readResumeMetadata);
    try {
      await run.waitForListening();
      await expect.poll(() => run.sessionHostOptions.length, { timeout: 10_000 }).toBe(2);
      const opened = () => run.sessionHostOptions.map(({ sessionId }) => sessionId);
      expect(opened().toSorted()).toEqual(['bot', 'second']);
      await expect
        .poll(async () => (await readRecycleState(directory))?.sessionIds.toSorted())
        .toEqual(['bot', 'ordinary', 'second']);
      expect(opened()).toHaveLength(2);
      run.releaseCreate();
      await expect.poll(() => opened()[2]).toBe('ordinary');
      expect(list).not.toHaveBeenCalled();
      // The fixture rejects host construction. No session discovery should run before an owner exists.
      expect(
        vi.mocked(serverPlugins.loadServerPackages).mock.calls.filter(([scope]) => scope === 'session'),
      ).toHaveLength(0);
      expect(mcp.loadMcpPlugins).not.toHaveBeenCalled();
      expect(sessionHistory.readSavedSelection).not.toHaveBeenCalled();
      expect(metadata.mock.calls.map(([, id]) => id).toSorted()).toEqual(['bot', 'ordinary', 'second']);
    } finally {
      await run.stop();
    }
  });

  it.each(['release', 'timeout', 'shutdown'] as const)('bounds the host readiness wait (%s)', async (outcome) => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let reached!: () => void;
    const blocked = new Promise<void>((resolve) => {
      reached = resolve;
    });
    const deadline = vi.spyOn(profiles, 'createDeadline');
    const realBundler = bundlers.createBundlerService;
    const run = await startRuntime(
      {},
      {
        prepare: async (root, directory, seed) => {
          await (await createWorkspaceRegistryAsync({ directory })).add({ id: 'w', root });
          seed.push({
            sessionId: 'bot',
            workspaceId: 'w',
            cwd: root,
            name: 'Bot',
            createdAt: '2026-01-01T00:00:00Z',
            bot: {},
          });
          await writeRecycleFile(directory, ['bot']);
        },
        listen: async () => {
          vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        },
      },
    );
    run.bundler.mockImplementation((options) => {
      const bundler = realBundler(options);
      vi.spyOn(bundler, 'globalPackages').mockImplementation(async () => {
        reached();
        await gate;
        return [];
      });
      return bundler;
    });
    try {
      await run.waitForListening();
      await blocked;
      // vi.waitFor advances fake timers while polling, consuming part of the readiness deadline.
      await expect
        .poll(() => deadline.mock.calls.some(([, ms]) => ms === 30_000), {
          timeout: 10_000,
        })
        .toBe(true);
      await vi.advanceTimersByTimeAsync(29_999);
      expect(run.hub().lifecycle.snapshot('bot')?.state).not.toBe('opening');
      expect(run.sessionHostOptions).toHaveLength(0);
      if (outcome === 'shutdown') {
        run.abort();
        release();
        vi.useRealTimers();
        await run.settled;
        expect(run.sessionHostOptions).toHaveLength(0);
        return;
      }
      if (outcome === 'release') release();
      else await vi.advanceTimersByTimeAsync(1);
      await run.waitForHosts();
    } finally {
      release();
      vi.useRealTimers();
      await run.stop();
    }
  });

  it.each([
    Object.assign(new Error('Unsupported or legacy SQLite session format'), { code: 'PO_SESSION_FORMAT_INCOMPATIBLE' }),
    new Error('SQLite session not found: one'),
    new Error('Postgres session not found: one'),
  ])('pauses automatic sweeps but allows manual Wake for %s', async (failure) => {
    let options!: hubs.HeadlessHubOptions;
    const notices: string[] = [];
    const run = await startRuntime(
      {},
      {
        prepare: async (root, directory, seed) => {
          await (await createWorkspaceRegistryAsync({ directory })).add({ id: 'w', root });
          for (const sessionId of ['one', 'two'])
            seed.push({ sessionId, workspaceId: 'w', cwd: root, name: sessionId, createdAt: '2026-01-01T00:00:00Z' });
        },
        notice: (message) => notices.push(message),
        onHub: (value) => {
          options = value;
        },
      },
    );
    try {
      await run.waitForListening();
      const revive = options.reviveSession!;
      const create = vi.mocked(run.hub().create).mockRejectedValue(failure);
      for (let sweep = 0; sweep < 3; sweep++) await expect(revive('one', { automatic: true })).resolves.toBe('paused');
      expect(create).toHaveBeenCalledTimes(1);
      expect(run.hub().lifecycle.snapshot('one')).toMatchObject({ state: 'paused' });
      await expect(revive('one')).rejects.toBe(failure);
      expect(create).toHaveBeenCalledTimes(2);
      expect(notices.filter((text) => text.includes('automatic recovery paused'))).toEqual([
        expect.stringContaining('use Wake'),
      ]);
      // Missing storage for a different session must not pause this parent.
      const other = new Error('SQLite session not found: other');
      create.mockRejectedValueOnce(other);
      await expect(revive('two', { automatic: true })).rejects.toBe(other);
      const busy = Object.assign(new Error('database is locked'), { errcode: 5 });
      create.mockRejectedValueOnce(busy);
      await expect(revive('two', { automatic: true })).rejects.toBe(busy);
      create.mockImplementation(
        async ({ sessionId }) =>
          ({
            id: sessionId,
            workspaceId: 'w',
            cwd: run.root,
            name: sessionId,
            createdAt: '2026-01-01T00:00:00Z',
          }) as never,
      );
      await expect(revive('two', { automatic: true })).resolves.toBe('revived');
      await expect(revive('one')).resolves.toBeUndefined();
      // The mocked hub does not run a real host. Simulate its release before the next sweep.
      const lifecycle = run.hub().lifecycle;
      lifecycle.transition('one', lifecycle.snapshot('one')!.attemptId, 'dormant');
      await expect(revive('one', { automatic: true })).resolves.toBe('revived');
    } finally {
      await run.stop();
    }
  });

  it.each(['wake', 'timeout', 'shutdown', 'mixed', 'removal'] as const)(
    'bounds due retries during %s recovery',
    async (action) => {
      const ids = ['one', 'two', 'three', 'four', 'five'];
      let directory = '';
      let options!: hubs.HeadlessHubOptions;
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const sandboxOpen = vi.fn(() => gate);
      let late: history.OpenSessionRecord[] = [];
      if (action === 'mixed') {
        vi.spyOn(sandboxRouters, 'createSandboxRouter').mockImplementation(() => {
          return {
            start() {},
            close: async () => undefined,
            contains: (id: string) => id === 'remote',
            connected: () => true,
            directoryReady: () => true,
            dormant: () => late,
            owns: (id: string) => id === 'late',
            mirror: () => undefined,
            mirrors: () => [],
            revive: sandboxOpen,
          } as unknown as sandboxRouters.SandboxRouter;
        });
      }
      const run = await startRuntime(
        {},
        {
          prepare: async (root, serverDirectory, seed) => {
            directory = serverDirectory;
            await (await createWorkspaceRegistryAsync({ directory })).add({ id: 'w', root });
            if (action === 'mixed') {
              const remote = path.join(root, 'remote');
              fs.mkdirSync(remote);
              await (
                await createWorkspaceRegistryAsync({ directory })
              ).add({ id: 'remote', root: remote, sandbox: 'test' });
              seed.push({
                sessionId: 'startup',
                workspaceId: 'w',
                cwd: root,
                name: 'Startup',
                createdAt: '2026-01-01T00:00:00Z',
                bot: {},
              });
              await writeRecycleFile(directory, ['startup']);
            }
            for (const sessionId of ids)
              seed.push({ sessionId, workspaceId: 'w', cwd: root, name: sessionId, createdAt: '2026-01-01T00:00:00Z' });
          },
          onHub: (value) => {
            options = value;
          },
        },
      );
      try {
        await run.waitForListening();
        const startLateSandbox = async () => {
          late = [
            {
              sessionId: 'late',
              workspaceId: 'remote',
              cwd: path.join(run.root, 'remote'),
              name: 'Late',
              createdAt: '2026-01-01T00:00:00Z',
              bot: {},
            },
          ];
          void options.reviveSession!('late', { automatic: true });
          await expect.poll(() => sandboxOpen.mock.calls.length).toBe(1);
        };
        if (action === 'mixed') {
          await run.waitForHosts();
          expect(run.sessionHostOptions[0]?.sessionId).toBe('startup');
        }
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        const failure = Object.assign(new Error('provider not ready'), { lifecycleReason: 'provider_not_ready' });
        const create = vi.mocked(run.hub().create).mockClear().mockRejectedValue(failure);
        for (const id of ids) await expect(options.reviveSession!(id, { automatic: true })).rejects.toBe(failure);
        if (action === 'mixed') await startLateSandbox();
        let full!: () => void;
        const atCapacity = new Promise<void>((resolve) => {
          full = resolve;
        });
        let manual: string | undefined;
        const stopped = new Error('stopped');
        create.mockImplementation(async ({ sessionId }) => {
          if (create.mock.calls.length === ids.length + 2) full();
          if (sessionId === manual)
            return {
              id: sessionId,
              workspaceId: 'w',
              cwd: run.root,
              name: sessionId,
              createdAt: '2026-01-01T00:00:00Z',
            } as never;
          await gate;
          throw stopped;
        });
        const retries = () => create.mock.calls.slice(ids.length).map(([options]) => options.sessionId);
        await vi.advanceTimersByTimeAsync(1_000);
        if (action === 'mixed') {
          // Startup and the late sandbox already own both permits. Free only startup first.
          expect(retries()).toHaveLength(0);
          run.releaseCreate();
          await expect.poll(() => retries().length).toBe(1);
          release();
          await expect.poll(() => retries().toSorted()).toEqual(ids.toSorted());
          expect(sandboxOpen).toHaveBeenCalledExactlyOnceWith('late', { automatic: true });
          return;
        }
        await atCapacity;
        expect(retries()).toHaveLength(2);
        expect(new Set(retries()).size).toBe(2);
        const [queued, remaining] = ids.filter((id) => !retries().includes(id));
        if (action === 'removal') {
          await options.manager.closeSession(queued!);
          release();
          await expect.poll(() => retries().toSorted()).toEqual(ids.filter((id) => id !== queued).toSorted());
          await expect(options.reviveSession!(queued!, { automatic: true })).resolves.toBe('not_found');
          return;
        }
        if (action === 'timeout') {
          const signals = create.mock.calls.slice(ids.length).map(([host]) => host.startupSignal);
          await vi.advanceTimersByTimeAsync(59_999);
          expect(signals.every((signal) => signal && !signal.aborted)).toBe(true);
          await vi.advanceTimersByTimeAsync(1);
          expect(signals.every((signal) => signal?.aborted)).toBe(true);
          // The mocked host ignores cancellation. Only its actual settlement frees a slot.
          expect(retries()).toHaveLength(2);
          release();
          await expect.poll(() => retries().toSorted()).toEqual(ids.toSorted());
          return;
        }
        if (action === 'shutdown') {
          run.abort();
          expect(create.mock.calls.slice(ids.length).every(([host]) => host.startupSignal?.aborted)).toBe(true);
          release();
          vi.useRealTimers();
          await run.settled;
          expect(retries()).toHaveLength(2);
          expect(await readRecycleState(directory)).toBeUndefined();
          return;
        }
        // Join an active attempt, but bypass both occupied slots for a different Wake.
        const joined = options.reviveSession!(retries()[0]!).catch((error: unknown) => error);
        manual = queued!;
        await expect(options.reviveSession!(manual)).resolves.toBeUndefined();
        expect(retries().slice(2)).toEqual([manual]);
        release();
        await expect(joined).resolves.toBe(stopped);
        await expect.poll(() => retries()).toContain(remaining);
        await expect.poll(() => retries().toSorted()).toEqual(ids.toSorted());
      } finally {
        release();
        vi.useRealTimers();
        await run.stop();
      }
    },
  );

  it('only recovers unfinished work regardless of assistant revision', async () => {
    let directory = '';
    const run = await startRuntime(
      {},
      {
        prepare: async (root, serverDirectory, seed) => {
          directory = serverDirectory;
          await (await createWorkspaceRegistryAsync({ directory })).add({ id: 'w', root });
          for (const sessionId of ['idle', 'requested', 'changed']) {
            seed.push({
              sessionId,
              workspaceId: 'w',
              cwd: root,
              name: sessionId,
              createdAt: new Date().toISOString(),
              bot: {},
              botRevision: sessionId === 'changed' ? 4 : 3,
              idleAssistantRevision: 3,
            });
          }
          await writeRecycleFile(directory, ['requested'], { kind: 'live' });
        },
      },
    );
    try {
      await run.waitForListening();
      await run.waitForHosts(1);
      run.releaseCreate();
      await vi.waitFor(async () => expect((await readRecycleState(directory))?.sessionIds).toEqual([]));
      expect(run.sessionHostOptions.map(({ sessionId }) => sessionId).sort()).toEqual(['requested']);
      const saved = run.sessions().list();
      expect(saved.filter((row) => row.idleAssistantRevision !== undefined).map((row) => row.sessionId)).toEqual([
        'idle',
      ]);
      expect(saved.find((row) => row.sessionId === 'changed')?.botRevision).toBe(4);
    } finally {
      await run.stop();
    }
  });
  it.each(['clean', 'recycle', 'crash', 'blocked', 'blocked-empty'] as const)(
    'only restores recorded unfinished assistants on %s startup',
    async (kind) => {
      let directory = '';
      const run = await startRuntime(
        {},
        {
          prepare: async (root, serverDirectory, seed) => {
            directory = serverDirectory;
            await (await createWorkspaceRegistryAsync({ directory })).add({ id: 'w', root });
            for (const sessionId of ['missing', 'bot1', 'bot2', 'ordinary', 'step'])
              seed.push({
                sessionId,
                workspaceId: 'w',
                cwd: sessionId === 'missing' ? path.join(root, 'gone') : root,
                name: sessionId,
                createdAt: new Date().toISOString(),
                ...(sessionId === 'ordinary' ? {} : { bot: { wakePeriodMs: 900_000 }, botRevision: 3 }),
                ...(sessionId === 'step' ? { sessionProvenance: 'workflow' } : {}),
              });
            if (kind !== 'clean')
              await writeRecycleFile(directory, kind === 'blocked-empty' ? [] : ['bot1'], {
                ...(kind === 'recycle' ? {} : { kind: 'live' }),
                ...(kind.startsWith('blocked') ? { crashRestores: [Date.now() - 2, Date.now() - 1] } : {}),
              });
          },
        },
      );
      try {
        await run.waitForListening();
        if (kind.startsWith('blocked') || kind === 'clean') {
          await vi.waitFor(async () => expect((await readRecycleState(directory))?.kind).toBe('live'));
          expect(run.sessionHostOptions).toHaveLength(0);
        } else {
          await run.waitForHosts(1);
          run.releaseCreate();
          expect(run.sessionHostOptions.map(({ sessionId }) => sessionId).sort()).toEqual(['bot1']);
          await vi.waitFor(async () => expect((await readRecycleState(directory))?.sessionIds).toEqual([]));
          const state = await readRecycleState(directory);
          expect(state?.crashRestores).toHaveLength(kind === 'crash' ? 1 : 0);
        }
        const saved = run.sessions().list();
        expect(saved.find(({ sessionId }) => sessionId === 'bot1')).toMatchObject({
          bot: { wakePeriodMs: 900_000 },
          botRevision: 3,
        });
        expect(saved.map(({ sessionId }) => sessionId)).toEqual(
          expect.arrayContaining(['ordinary', 'step', 'bot1', 'bot2']),
        );
      } finally {
        await run.stop();
      }
    },
  );

  it.each(['clean', 'crash-empty', 'blocked', 'blocked-empty', 'shutdown'] as const)(
    'keeps late sandbox assistants dormant on %s startup',
    async (kind) => {
      const blocked = kind.startsWith('blocked');
      let directory = '';
      let routerOptions!: sandboxRouters.SandboxRouterOptions;
      let records: history.OpenSessionRecord[] = [];
      const revive = vi.fn(async () => undefined);
      vi.spyOn(sandboxRouters, 'createSandboxRouter').mockImplementation((options) => {
        routerOptions = options;
        return {
          start() {},
          close: async () => undefined,
          contains: () => true,
          connected: () => true,
          directoryReady: () => true,
          dormant: () => records,
          owns: () => true,
          mirrors: () => [],
          revive,
        } as unknown as sandboxRouters.SandboxRouter;
      });
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const run = await startRuntime(
        {},
        {
          prepare: async (root, serverDirectory) => {
            directory = serverDirectory;
            await (await createWorkspaceRegistryAsync({ directory })).add({ id: 'w', root, sandbox: 'test' });
            if (kind === 'shutdown') {
              const write = idleRestarts.writeRecycleFile;
              vi.spyOn(idleRestarts, 'writeRecycleFile').mockImplementationOnce(async (...args) => {
                await gate;
                return write(...args);
              });
            } else if (kind !== 'clean')
              await writeRecycleFile(directory, kind === 'blocked' ? ['saved'] : [], {
                kind: 'live',
                ...(blocked ? { crashRestores: [Date.now() - 2, Date.now() - 1] } : {}),
              });
          },
        },
      );
      try {
        await run.waitForListening();
        expect(revive).not.toHaveBeenCalled();
        records = ['bot1', 'ordinary', 'step'].map((sessionId) => ({
          sessionId,
          workspaceId: 'w',
          cwd: run.root,
          name: sessionId,
          createdAt: '2026-01-01T00:00:00Z',
          ...(sessionId === 'ordinary' ? {} : { bot: {} }),
          ...(sessionId === 'step' ? { sessionProvenance: 'workflow' } : {}),
        }));
        if (kind === 'shutdown') {
          await expect.poll(() => vi.mocked(idleRestarts.writeRecycleFile).mock.calls.length).toBe(1);
          run.abort();
          routerOptions.onAssistantDirectoryReady?.('w');
          release();
          await run.settled;
          expect(revive).not.toHaveBeenCalled();
          expect(idleRestarts.writeRecycleFile).toHaveBeenCalledOnce();
          expect(fs.existsSync(path.join(directory, 'recycle.json'))).toBe(false);
          return;
        }
        routerOptions.onAssistantDirectoryReady?.('w');
        await vi.waitFor(async () => expect((await readRecycleState(directory))?.kind).toBe('live'));
        expect((await readRecycleState(directory))?.sessionIds).not.toContain('bot1');
        // A reconnect, or assistants created/stopped later, must not repeat startup recovery.
        records = [
          ...records,
          {
            sessionId: 'bot2',
            workspaceId: 'w',
            cwd: run.root,
            name: 'Bot2',
            createdAt: '2026-01-01T00:00:00Z',
            bot: {},
          },
        ];
        routerOptions.onAssistantDirectoryReady?.('w');
        run.abort();
        await run.settled;
        expect(revive).not.toHaveBeenCalled();
      } finally {
        release();
        await run.stop();
      }
    },
  );

  it('pauses automatic recovery for a missing checkout without dropping the saved session', async () => {
    let options!: hubs.HeadlessHubOptions;
    let directory = '';
    const run = await startRuntime(
      {},
      {
        prepare: async (root, serverDirectory, seed) => {
          directory = serverDirectory;
          await (await createWorkspaceRegistryAsync({ directory })).add({ id: 'w', root });
          seed.push({
            sessionId: 'saved',
            workspaceId: 'w',
            cwd: path.join(root, 'missing-worktree'),
            name: 'Saved session',
            createdAt: new Date().toISOString(),
            bot: {},
          });
          await writeRecycleFile(directory, ['saved'], { kind: 'live' });
        },
        onHub: (value) => {
          options = value;
        },
      },
    );
    try {
      await run.waitForListening();
      const lifecycle = run.hub().lifecycle;
      // Listening precedes the asynchronous recovery sweep.
      await expect
        .poll(() => lifecycle.snapshot('saved'), { timeout: 10_000 })
        .toMatchObject({
          state: 'paused',
          attemptId: 0,
          reason: 'checkout_missing',
        });
      const revive = options.reviveSession!;
      for (let sweep = 0; sweep < 2; sweep++)
        await expect(revive('saved', { automatic: true })).resolves.toBe('paused');
      expect(lifecycle.snapshot('saved')?.attemptId).toBe(0);
      await vi.waitFor(async () => expect((await readRecycleState(directory))?.sessionIds).toEqual([]));
      expect(run.sessions().list()).toEqual([expect.objectContaining({ sessionId: 'saved' })]);
      await expect(revive('saved')).rejects.toThrow(
        `The folder this session ran in no longer exists: ${path.join(run.root, 'missing-worktree')}`,
      );

      fs.mkdirSync(path.join(run.root, 'missing-worktree'));
      const waking = expect(revive('saved', { automatic: true })).rejects.toThrow('launch session not started');
      await run.waitForHosts();
      expect(run.sessionHostOptions[0]?.sessionId).toBe('saved');
      run.releaseCreate();
      await waking;
    } finally {
      await run.stop();
    }
  });

  it('skips workflow step children in crash restore and joins owner revival', async () => {
    let options: hubs.HeadlessHubOptions;
    let directory = '';
    const run = await startRuntime(
      {},
      {
        prepare: async (root, serverDirectory, seed) => {
          directory = serverDirectory;
          await (await createWorkspaceRegistryAsync({ directory })).add({ id: 'w', root });
          for (const [sessionId, sessionProvenance] of [
            ['step', 'workflow'],
            ['owner', undefined],
          ] as const) {
            seed.push({
              sessionId,
              sessionProvenance,
              workspaceId: 'w',
              cwd: root,
              name: sessionId,
              createdAt: new Date().toISOString(),
            });
          }
          await writeRecycleFile(directory, ['step', 'owner'], { kind: 'live' });
        },
        onHub: (value) => {
          options = value;
        },
      },
    );
    try {
      await run.waitForHosts();
      expect(run.sessionHostOptions[0]!.sessionId).toBe('owner');
      const waking = options!.reviveSession!('owner', { automatic: true });
      const failed = expect(waking).rejects.toThrow('launch session not started');
      await Promise.resolve();
      expect(run.sessionHostOptions).toHaveLength(1);
      run.releaseCreate();
      await failed;
      expect(run.sessionHostOptions).toHaveLength(1);
      await vi.waitFor(async () => expect((await readRecycleState(directory))?.sessionIds).not.toContain('step'));
      expect(
        run
          .sessions()
          .list()
          .map((record) => record.sessionId),
      ).toContain('step');
    } finally {
      await run.stop();
    }
  });

  it('reopens a dormant workflow step session for its owner and refuses every other target', async () => {
    let options!: hubs.HeadlessHubOptions;
    let directory = '';
    const run = await startRuntime(
      {},
      {
        prepare: async (root, serverDirectory, seed) => {
          directory = serverDirectory;
          await (await createWorkspaceRegistryAsync({ directory })).add({ id: 'w', root });
          for (const [sessionId, sessionProvenance] of [
            ['step', 'workflow'],
            ['ordinary', undefined],
          ] as const)
            seed.push({
              sessionId,
              parentSessionId: 'owner',
              sessionProvenance,
              workspaceId: 'w',
              cwd: root,
              name: sessionId,
              createdAt: new Date().toISOString(),
            });
        },
        onHub: (value) => {
          options = value;
        },
      },
    );
    try {
      await run.waitForListening();
      const workflowContext = { run: { ownerSessionId: 'owner' } };
      const reopen = (overrides: Record<string, unknown> = {}) =>
        options.createSession!({
          cwd: run.root,
          name: 'Step',
          parentSessionId: 'owner',
          sessionProvenance: 'workflow',
          workflowContext,
          reopenSessionId: 'step',
          ...overrides,
        } as never);
      const refused = 'Only a dormant step session of this workflow session can be reopened.';
      for (const overrides of [
        { reopenSessionId: 'ordinary' },
        { reopenSessionId: 'missing' },
        { cwd: path.join(run.root, 'other') },
        { workflowContext: undefined },
        { parentSessionId: 'foreign', workflowContext: { run: { ownerSessionId: 'foreign' } } },
      ])
        await expect(reopen(overrides)).rejects.toThrow(refused);
      expect(run.sessionHostOptions).toEqual([]);
      const opening = reopen().catch((error: unknown) => error);
      await run.waitForHosts();
      expect(run.sessionHostOptions[0]).toMatchObject({ sessionId: 'step', resume: true, workflowContext });
      // The step's own selection governs; the profile the session last ran with is not restored.
      expect(sessionHistory.readResumeMetadata).not.toHaveBeenCalled();
      // A second wake of the same record while the first is opening is refused, not raced.
      await expect(reopen()).rejects.toThrow(refused);
      run.releaseCreate();
      expect(await opening).toMatchObject({ message: 'launch session not started in this test' });
      expect(
        run
          .sessions()
          .list()
          .map((record) => record.sessionId),
      ).toContain('step');
    } finally {
      await run.stop();
    }
  });

  it('reconciles dormant groups before hub.create across revival, workflow reopen, and history resume', async () => {
    let options!: hubs.HeadlessHubOptions;
    const run = await startRuntime(
      {},
      {
        prepare: async (root, serverDirectory, seed) => {
          await (await createWorkspaceRegistryAsync({ directory: serverDirectory })).add({ id: 'w', root });
          const now = new Date().toISOString();
          seed.push({
            sessionId: 'edited',
            workspaceId: 'w',
            cwd: root,
            name: 'Edited',
            createdAt: now,
            groups: ['ops'],
          });
          seed.push({
            sessionId: 'cleared',
            workspaceId: 'w',
            cwd: root,
            name: 'Cleared',
            createdAt: now,
            groups: [],
          });
          seed.push({
            sessionId: 'step',
            parentSessionId: 'owner',
            sessionProvenance: 'workflow',
            workspaceId: 'w',
            cwd: root,
            name: 'Step',
            createdAt: now,
            groups: ['wf'],
          });
        },
        onHub: (value) => {
          options = value;
        },
      },
    );
    try {
      await run.waitForListening();
      const api = run.serverOptions();
      const captured: Array<{ sessionId: string; reconcileGroups?: readonly string[] }> = [];
      vi.spyOn(run.hub(), 'create').mockImplementation(async (sessionOptions) => {
        captured.push({
          sessionId: sessionOptions.sessionId,
          reconcileGroups: sessionOptions.reconcileGroups,
        });
        throw new Error('stop before launch');
      });

      await expect(options.reviveSession!('edited')).rejects.toThrow('stop before launch');
      await expect(options.reviveSession!('cleared')).rejects.toThrow('stop before launch');
      await expect(
        options.createSession!({
          cwd: run.root,
          name: 'Step',
          parentSessionId: 'owner',
          sessionProvenance: 'workflow',
          workflowContext: { run: { ownerSessionId: 'owner' } },
          reopenSessionId: 'step',
        } as never),
      ).rejects.toThrow('stop before launch');

      const savedRecords = [
        {
          summary: { id: 'edited', name: 'Edited', updatedAt: new Date().toISOString(), messageCount: 1 },
          execution: { cwd: run.root, repoRoot: run.root, workspaceId: 'w', groupingRoot: run.root },
        },
        {
          summary: { id: 'archived', name: 'Archived', updatedAt: new Date().toISOString(), messageCount: 1 },
          execution: { cwd: run.root, repoRoot: run.root, workspaceId: 'w', groupingRoot: run.root },
        },
      ];
      vi.spyOn(history, 'listSavedSessionRecords').mockImplementation(
        async (_sessions, _workspaceRoot, _active, _workspaceId, _onUnreadable, window) => {
          const filtered = window
            ? savedRecords
                .filter((record) => window.include(record.summary.id, Date.parse(record.summary.updatedAt)))
                .slice(0, window.limit)
            : savedRecords;
          return filtered as never;
        },
      );
      await expect(api.resumeWorkspaceSession!('w', 'edited')).rejects.toThrow('stop before launch');
      await expect(api.resumeWorkspaceSession!('w', 'archived')).rejects.toThrow('stop before launch');

      expect(captured).toEqual([
        { sessionId: 'edited', reconcileGroups: ['ops'] },
        { sessionId: 'cleared', reconcileGroups: [] },
        { sessionId: 'step', reconcileGroups: ['wf'] },
        { sessionId: 'edited', reconcileGroups: ['ops'] },
        { sessionId: 'archived', reconcileGroups: undefined },
      ]);
    } finally {
      await run.stop();
    }
  });

  it('admits both Session MCP and Federation migrations into host storage before the first session mounts', async () => {
    const trustedMap = new Map([
      ['@agimon-ai/po-session-mcp', { module: 'session-mcp', url: 'file:///session-mcp.mjs' }],
      ['@agimon-ai/po-federation', { module: 'federation', url: 'file:///federation.mjs' }],
    ]);
    const hostEntries = [
      { packageName: '@agimon-ai/po-session-mcp', scopes: ['session'] },
      { packageName: '@agimon-ai/po-federation', scopes: ['session'] },
      { packageName: '@agimon-ai/po-unrelated', scopes: ['session'] },
    ] as never;
    const trustedByIdentity = new WeakMap<object, typeof trustedMap>([[hostEntries, trustedMap]]);
    const migrationCalls: Array<{
      entries: readonly { packageName: string }[];
      trustedStorageSources: ReadonlyMap<string, { readonly module: string; readonly url: string }> | undefined;
    }> = [];
    const loadMigrations = vi.spyOn(serverPlugins, 'loadServerMigrationSources').mockImplementation(async (options) => {
      migrationCalls.push({
        entries: options.entries as readonly { packageName: string }[],
        trustedStorageSources: options.trustedStorageSources,
      });
      return [...trustedMap.keys()].map((ownerPackage) => {
        const prefix = sanitizePluginDbPrefix(ownerPackage);
        const statement = 'CREATE TABLE ' + prefix + '_rows (session_id TEXT NOT NULL)';
        const step = {
          version: 1,
          name: 'rows',
          statements: [statement],
          checksum: createHash('sha256').update(statement).digest('hex'),
        };
        return {
          ownerPackage,
          required: true,
          contributions: [{ ownerPackage, prefix, migrations: { sqlite: [step], postgres: [step] } }],
        };
      });
    });
    let hostMigrations: readonly { ownerPackage: string }[] | undefined;
    const run = await startRuntime(
      { noSession: true },
      {
        onHub(options) {
          hostMigrations = options.platform.dbMigrationSources;
          vi.spyOn(serverPlugins, 'loadServerPackages').mockImplementation(async (scope) => {
            if (scope === 'host') return { ...(await loadSandboxDatabase()), entries: hostEntries } as never;
            return { packages: [], entries: [] } as never;
          });
        },
        prepare: async () => {
          const originalBundler = bundlers.createBundlerService;
          vi.spyOn(bundlers, 'createBundlerService').mockImplementation((...args) => {
            const service = originalBundler(...args);
            return {
              ...service,
              packageEntries: async (root) => {
                await service.packageEntries(root);
                return hostEntries;
              },
              trustedStorageSources: (entries) => trustedByIdentity.get(entries as object),
            };
          });
        },
      },
    );
    try {
      await run.waitForListening();
      expect(loadMigrations).toHaveBeenCalledOnce();
      expect(migrationCalls[0]?.entries.map((entry) => entry.packageName)).toEqual([
        '@agimon-ai/po-session-mcp',
        '@agimon-ai/po-federation',
      ]);
      expect(migrationCalls[0]?.trustedStorageSources).toBe(trustedMap);
      expect(hostMigrations?.map((source) => source.ownerPackage)).toContain('@agimon-ai/po-federation');
      expect(hostMigrations?.map((source) => source.ownerPackage)).toContain('@agimon-ai/po-session-mcp');
    } finally {
      await run.stop();
    }
  });
});

// Run with -t 'session wake baseline' --coverage.enabled=false. Compare like-for-like
// fixture runs only: real HTTP, registry, workspace and lifecycle, synthetic agent I/O.
it.each([false, true])('session wake baseline, cold staged=%s', async (coldStaged: boolean) => {
  const serve = servers.serveHeadlessServer;
  const started = performance.now();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const events: { name: string; attributes?: Record<string, unknown> }[] = [];
  const dispatch = vi.fn((_sessionId: string, _clientRequestId: string) => performance.now());
  const ids = ['cold', 'warm', 'left', 'right', 'concurrent', 'failed', 'saved', 'early', 'control', 'staged'];
  const firstSend = new Map<string, number>();
  const match = (id: string): boolean => id === 'cold' || id === 'control' || id === 'staged';
  const preparation = new Map<string, number>();
  let failActivation = true;
  const committed = new Map<string, string>();
  const run = await startRuntime(
    {},
    {
      recordEvent: (name, attributes) => events.push({ name, attributes }),
      prepare: async (root, directory, seed) => {
        fs.mkdirSync(path.join(root, '.git'));
        await (await createWorkspaceRegistryAsync({ directory })).add({ id: 'w', root });
        for (const sessionId of ids)
          seed.push({
            sessionId,
            workspaceId: 'w',
            cwd: root,
            name: sessionId,
            createdAt: new Date().toISOString(),
          });
      },
      liveHost: async ({ sessionId }) =>
        ({
          runtime: {
            sessionId,
            exited: new Promise(() => undefined),
            customSnapshot: async () => ({ available: false }),
            readResumeStatistics: async () => ({ messageCount: 0 }),
            session: { snapshot: async () => ({ groups: [] }) },
            runAtToolBoundary: async (operation: () => Promise<unknown>) => operation(),
            readState: async () => ({ isStreaming: false, isCompacting: false }),
            lookupPromptReceipt: async () => undefined,
            submitPrompt: async (...args: Parameters<HeadlessSessionHost['runtime']['submitPrompt']>) => {
              const { clientRequestId, permitted } = args[8]!;
              if (!permitted!()) throw new Error('Stale admission');
              if (match(sessionId)) firstSend.set(sessionId, performance.now());
              else dispatch(sessionId, clientRequestId);
              return {
                settled: Promise.resolve(),
                ordinaryReceipt: {
                  status: 'admitted',
                  intent: 'ordinary_prompt',
                  clientRequestId,
                  receiptId: clientRequestId,
                },
              };
            },
          },
          prepareAdmission: async () => ({
            submit: async (
              _message: string,
              _actor: unknown,
              request: { clientRequestId: string; actorKey: string; permitted(): boolean },
            ) => {
              if (!request.permitted() || committed.has(request.clientRequestId)) throw Error('denied');
              committed.set(request.clientRequestId, request.actorKey);
              return {
                settled: release.promise,
                ordinaryReceipt: {
                  status: 'admitted',
                  intent: 'ordinary_prompt',
                  clientRequestId: request.clientRequestId,
                  receiptId: request.clientRequestId,
                },
              };
            },
            lookup: async (clientRequestId: string, key: string) =>
              committed.get(clientRequestId) === key ? { receiptId: clientRequestId } : undefined,
          }),
          installInventory: vi.fn(),
          preparePackages: vi.fn(),
          activatePackages: async () => {
            if (match(sessionId)) {
              const start = performance.now();
              await new Promise<void>((resolve: () => void) => setTimeout(resolve, 50));
              preparation.set(sessionId, performance.now() - start);
              if (committed.has(sessionId)) firstSend.set(sessionId, performance.now());
            }
            if (sessionId === 'early') await release.promise;
            if (sessionId === 'failed' && failActivation) throw new Error('Session activation failed');
            if (sessionId === 'concurrent') {
              entered.resolve();
              await release.promise;
            }
          },
          reloadPackages: vi.fn(),
          canDispatch: () => true,
          onPresentationFrame: () => () => {},
          dispose: vi.fn(),
        }) as unknown as HeadlessSessionHost,
    },
  );
  let server: Awaited<ReturnType<typeof serve>> | undefined;
  try {
    await run.waitForListening();
    const options = run.serverOptions();
    vi.spyOn(run.bundler.mock.results[0]!.value, 'readDormantApi').mockResolvedValue(Response.json({ tasks: [1] }));

    server = await serve({
      ...options,
      earlyPromptAdmission: false, // Full-ready reference for the matched control.
      port: 0,
      originHostId: 'fixture',
      sessionMcp: undefined,
      teamMode: () => false,
    });
    const base = server.url + '/api/workspaces/w/sessions/';
    const headers = { 'x-po-token': options.token! };
    const samples: Record<string, number> = {};
    const submit = async (id: string, clientRequestId: string = id) => {
      const before = performance.now();
      const response = await fetch(base + id + '/submit', {
        headers,
        method: 'POST',
        body: JSON.stringify({ message: 'fixture-only prompt', clientRequestId }),
      });
      const body = await response.json();
      samples[clientRequestId] = performance.now() - before;
      expect(response.status, JSON.stringify(body)).toBe(id === 'failed' || clientRequestId === 'during' ? 409 : 200);
      if (response.ok) expect(body).toEqual({ ok: true, receiptId: clientRequestId });
    };
    const coldServer = await serve({
      ...options,
      port: 0,
      originHostId: 'fixture',
      sessionMcp: undefined,
      teamMode: () => false,
      earlyPromptAdmission: coldStaged,
    });
    try {
      const start = performance.now();
      const response = await fetch(coldServer.url + '/api/workspaces/w/sessions/cold/submit', {
        method: 'POST',
        headers,
        body: JSON.stringify({ message: 'matched', clientRequestId: 'cold' }),
      });
      expect(await response.json()).toEqual({ ok: true, receiptId: 'cold' });
      samples.cold = performance.now() - start;
      samples.coldIncludingStartup = performance.now() - started;
      if (coldStaged) expect(firstSend.has('cold')).toBe(false);
      await expect.poll(() => firstSend.has('cold'), { interval: 5 }).toBe(true);
      samples.coldDispatch = firstSend.get('cold')! - start;
      committed.delete('cold');
    } finally {
      await coldServer.close();
    }
    await submit('warm');
    await Promise.all([submit('left'), submit('right')]);
    const first = submit('concurrent');
    await Promise.race([entered.promise, first]);
    expect(options.openingAdmissions?.read('concurrent')?.generation).toBe(
      run.hub().lifecycle.snapshot('concurrent')?.attemptId,
    );
    expect(run.hub().session('concurrent')).toBeUndefined();
    vi.mocked(sessionHistory.readResumeMetadata).mockResolvedValueOnce({
      selection: { preset: 'deleted', domains: [] },
      origin: {},
    });
    const check = await fetch(base + 'concurrent/recovery', { headers });
    expect(check.status).toBe(200);
    expect(await check.json()).toMatchObject({ blockers: [{ kind: 'preset', missing: 'deleted' }] });
    const apply = await fetch(base + 'concurrent/recovery', {
      headers,
      method: 'POST',
      body: JSON.stringify({
        action: 'apply',
        changes: [{ kind: 'preset', missing: 'deleted', replacement: 'minimal' }],
      }),
    });
    expect(apply.status).toBe(409);
    expect((await fetch(base + 'missing/recovery', { headers })).status).toBe(404);
    await submit('concurrent', 'during');
    expect(run.hub().lifecycle.snapshot('concurrent')?.state).not.toBe('ready');
    expect(samples).not.toHaveProperty('concurrent');

    expect(firstSend.has('cold')).toBe(true);
    expect(dispatch).toHaveBeenCalledTimes(3);
    const before = performance.now();
    vi.mocked(sessionHistory.readResumeMetadata).mockResolvedValueOnce({
      selection: { preset: 'minimal', domains: [] },
      origin: { directories: { agentDirectory: path.join(run.root, 'home', '.po', 'agent') } },
    });
    const saved = await fetch(base + 'saved/plugins/task/tasks', { headers });

    expect(await saved.json()).toMatchObject({ tasks: [1] });
    samples.saved = performance.now() - before;
    expect(run.sessionHostOptions.map((host) => host.sessionId)).not.toContain('saved');
    const fast = await serve({
      ...options,
      port: 0,
      originHostId: 'fixture',
      sessionMcp: undefined,
      teamMode: () => false,
      earlyPromptAdmission: true,
    });
    try {
      const url = fast.url + '/api/workspaces/w/sessions/early';
      const post = (message: string) =>
        fetch(url + '/submit', { method: 'POST', headers, body: JSON.stringify({ message, clientRequestId: 'once' }) });
      const begun = performance.now();
      const results = await Promise.all([post('one'), post('two')]);
      samples.early = performance.now() - begun;
      expect(results.map((response: Response) => response.status).sort((a: number, b: number) => a - b)).toEqual([
        200, 409,
      ]);
      expect(committed.size).toBe(1);
      expect(await (await fetch(url + '/receipts/once', { headers })).json()).toEqual({ ok: true, receiptId: 'once' });
      expect((await fetch(url + '/receipts/missing', { headers })).status).toBe(404);
      expect(run.hub().session('early')).toBeUndefined();
      expect(
        run.sessionHostOptions.filter((host: (typeof run.sessionHostOptions)[number]) => host.sessionId === 'early'),
      ).toHaveLength(1);
      // Same warm inventory and fixed synthetic activation cost, one ordinary POST per owner.
      for (const [id, origin] of [
        ['control', server.url],
        ['staged', fast.url],
      ] as const) {
        const start = performance.now();
        const response = await fetch(origin + '/api/workspaces/w/sessions/' + id + '/submit', {
          method: 'POST',
          headers,
          body: JSON.stringify({ message: 'matched', clientRequestId: id }),
        });
        expect(await response.json()).toEqual({ ok: true, receiptId: id });
        samples[id + 'Ack'] = performance.now() - start;
        if (id === 'staged') expect(firstSend.has(id)).toBe(false);
        await expect.poll(() => firstSend.has(id), { interval: 5 }).toBe(true);
        samples[id + 'Dispatch'] = firstSend.get(id)! - start;
      }
    } finally {
      release.resolve();
      await fast.close();
    }
    await first;
    await submit('failed');
    expect(options.openingAdmissions?.read('failed')).toBeUndefined();
    expect(run.hub().session('failed')).toBeUndefined();
    const retryCheck = await fetch(base + 'failed/recovery', { headers });
    expect(retryCheck.status).toBe(200);
    expect(await retryCheck.json()).toEqual({ blockers: [] });
    failActivation = false;
    const retry = await fetch(base + 'failed/revive', { headers, method: 'POST' });
    expect(retry.status).toBe(200);
    expect(run.hub().session('failed')).toBeDefined();
    expect(options.openingAdmissions?.read('concurrent')).toBeUndefined();
    expect(run.sessionHostOptions.filter((host) => host.sessionId === 'concurrent')).toHaveLength(1);
    expect(dispatch.mock.calls.map(([, id]) => id).sort()).toEqual(['concurrent', 'left', 'right', 'warm']);
    const phases = (id: string) =>
      events.flatMap(({ name, attributes }) =>
        name === 'po_server.session_wake' && attributes?.session_id === id ? [attributes] : [],
      );
    const warm = phases('warm');
    expect(warm.map((event) => event.phase)).toEqual([
      'admission_published',
      'shared_discovery',
      'live_published',
      'durable_input_committed',
      'submit_acknowledged',
    ]);
    expect(warm[1]?.outcome).toBe('hit');
    for (const event of warm) {
      expect(event).toMatchObject({
        host_run_id: options.hostRunId,
        attempt_id: run.hub().lifecycle.snapshot('warm')!.attemptId,
        trigger: 'wake',
      });
      expect(event.duration_ms).toBeGreaterThanOrEqual(0);
    }
    expect(phases('saved')).toMatchObject([{ phase: 'saved_get', trigger: 'saved_read', outcome: 'success' }]);
    expect(phases('failed').map((event) => event.phase)).not.toContain('durable_input_committed');
    expect(JSON.stringify(events)).not.toContain('fixture-only prompt');
    for (const [id, elapsed] of preparation) {
      samples[id + 'Preparation'] = elapsed;
      const discovery = phases(id).find((event) => event.phase === 'shared_discovery');
      expect(discovery?.outcome).toBe(id === 'cold' ? 'miss' : 'hit');
      samples[id + 'Discovery'] = Number(discovery?.duration_ms);
    }
    console.info('session wake baseline (ms)', JSON.stringify({ coldStaged, ...samples }));
  } finally {
    release.resolve();
    await server?.close();
    await run.stop();
  }
});
