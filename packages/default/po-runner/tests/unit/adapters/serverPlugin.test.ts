import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { type BackgroundWorkProvider, type PoBackgroundWorkService } from '@agimon-ai/po-core/backgroundWork';
import { PO_CODEMODE_CONTRACT } from '@agimon-ai/po-core/codemode';
import {
  PoHeadlessHost,
  type PoHeadlessActivity,
  type PoHeadlessExecutionContext,
  type PoHeadlessHostService,
} from '@agimon-ai/po-core/headless';
import type { PoDirectEventBus } from '@agimon-ai/po-core/hubChannel';
import { PO_FS_SERVICE, type PoPlatform } from '@agimon-ai/po-core/platform';
import {
  PO_HOST_NETWORK_CONTRACT,
  PO_HOST_REGISTRIES_CONTRACT,
  PO_HOST_PROCESS_CONTRACT,
  PO_HOST_RUNTIME_CONTRACT,
  PO_HOST_TERMINAL_CONTRACT,
  PO_MODULE_LOADER_CONTRACT,
  PO_SERVER_HOST_CONTRACT,
  PO_SERVER_SCOPE_CONTRACT,
  PoServerScope,
  type PoServerHostService,
  type PoServerScopeService,
  type PoServiceContract,
} from '@agimon-ai/po-core/serverPlugin';
import { PO_WORKFLOW_CONTEXT_SERVICE } from '@agimon-ai/po-core/workflow';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Logger, References, Tracer } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { serverPlugin as runnerServerPlugin } from '../../../generated/server';
import { HISTORY_SWEEP_INTERVAL_MS, RUNNER_STATUS_POLL_MS } from '../../../src/constants/runnerRuntime';
import {
  PO_RUNNER_LAUNCH_CONTRACT,
  type PoRunnerLaunchService,
  type RunnerLaunchOperations,
} from '../../../src/exports/launch';
import { RUNNER_SERVER_SCOPE_CONTRACT } from '../../../src/extensions/workspaces/sessions/(backend)/_lib/serverRoot';
import { createRunnerServerRoot } from '../../../src/extensions/workspaces/sessions/(backend)/_lib/serverRoot';
import { SystemClock } from '../../../src/services/clock';
import { LifelineObserver } from '../../../src/services/lifeline';
import { setRunnerSettings } from '../../../src/services/runnerConfig';
import type { RunnerDependencies } from '../../../src/services/runnerDependencies/type';
import { createRunnerHost, type RunnerHost } from '../../../src/services/runnerHost';
import type { ProcessRegistryPort } from '../../../src/services/runnerRegistry';
import { createRunnerSequenceService } from '../../../src/services/runnerSequence';
import { createRunnerSequenceStore } from '../../../src/services/runnerSequenceStore';
import { createRunnerServerRuntime } from '../../../src/services/runnerServerRuntime';
import type { BashRunRequest } from '../../../src/types/bashRunService';
import type { RunnerRecord } from '../../../src/types/runnerRegistry';
import { deferred, FakeRunnerPaths, runnerEffectsForTest } from '../../doubles';

const lifecycleMocks = vi.hoisted(() => {
  const container = {
    bashRunService: { run: vi.fn() },
    environment: {} as Readonly<Record<string, string | undefined>>,
    processRegistry: undefined as ProcessRegistryPort | undefined,
    clock: {
      now: () => Date.now(),
      after: (ms: number, handler: () => void) => {
        const timer = setTimeout(handler, ms);
        return () => clearTimeout(timer);
      },
    },
    paths: {
      setSessionId: vi.fn(),
      storeDirectory: () => '/tmp/po-runner-store',
      stateDirectory: vi.fn(() => ''),
      repositoryPath: () => '/repo',
      sweepHistoryAsync: vi.fn(async () => ({ errors: [] })),
    },
    lifeline: { arm: vi.fn(async () => '/tmp/runner-lifeline.sock'), dispose: vi.fn() },
    runnerRegistry: {
      listBySession: vi.fn(async (_sessionId: string) => [
        {
          id: 'runner-a',
          name: 'server',
          pid: 42,
          command: 'sleep 60',
          cwd: '/repo',
          logPath: '/tmp/server.log',
          interactive: false,
          sessionId: 'session-a',
          startedAt: '2026-08-07T00:00:00.000Z',
          state: 'running',
          promoted: true,
          backend: 'native',
          hostPid: 7,
        },
      ]),
      listAll: vi.fn(async (): Promise<RunnerRecord[]> => []),
      list: vi.fn(async () => []),
      get: vi.fn(async (): Promise<unknown> => undefined),
      subscribe: vi.fn((_listener: () => void, _sessionId: string) => () => undefined),
      complete: vi.fn(async () => undefined),
      close: vi.fn(),
    },
    launcher: {},
    rmuxBackend: {},
    processControl: { isAlive: vi.fn((_pid: number) => false) },
    ptyHost: { disposeAll: vi.fn(async () => undefined) },
  };
  return {
    container,
    createContainer: vi.fn(
      (options: {
        environment: Readonly<Record<string, string | undefined>>;
        processRegistry: ProcessRegistryPort;
        settings?: import('../../../src/types/runnerSettings').RunnerSettings;
        platform?: import('../../../src/services/runnerPlatform').RunnerHostPlatform;
      }) => {
        container.environment = options.environment;
        container.processRegistry = options.processRegistry;
        return { ...container, settings: options.settings, platform: options.platform };
      },
    ),
    reconcileActiveRunners: vi.fn(async () => ({ reclaimed: [], errors: [] })),
    stopRunnerProcess: vi.fn(async () => true),
  };
});

vi.mock('../../../src/services/runnerDependencies/sync', () => ({
  createRunnerDependencies: lifecycleMocks.createContainer,
}));
vi.mock('../../../src/services/reconcile', () => ({
  reconcileActiveRunners: lifecycleMocks.reconcileActiveRunners,
  stopRunnerProcess: lifecycleMocks.stopRunnerProcess,
}));

type MountedApi = Parameters<PoServerHostService['registerApi']>[0];

/** Scopes and hosts a test opened, closed after it. */
const scopes: PoServerScope[] = [];
const hosts: RunnerHost[] = [];
let sessionTemp: string;

const registryStub = (): ProcessRegistryPort =>
  ({ registerProcess: vi.fn(), releaseProcess: vi.fn(), listProcesses: vi.fn(), close: vi.fn() }) as never;

/** The shared housekeeping on real timers, for tests about what it does for a runtime. */
function realHost(statusPollMs = RUNNER_STATUS_POLL_MS): RunnerHost {
  const host = createRunnerHost({
    processRegistry: registryStub(),
    clock: new SystemClock(),
    statusPollMs,
    historySweepMs: HISTORY_SWEEP_INTERVAL_MS,
    onWarning: (message) => process.emitWarning(message),
  });
  hosts.push(host);
  return host;
}

/** A host that keeps no house, for tests about one runtime on its own. */
function stubHost(): RunnerHost {
  return {
    processRegistry: registryStub(),
    attach: vi.fn(() => () => undefined),
    registerOwner: vi.fn(() => () => undefined),
    getOwner: vi.fn(() => undefined),
    dispose: vi.fn(async () => {}),
  };
}

/** Values created per call and disposed together, standing in for a hub's shared store. */
function localResources() {
  const disposers: (() => void | Promise<void>)[] = [];
  return {
    resources: {
      async acquire<T>(_key: unknown, create: () => T | Promise<T>, dispose?: (value: T) => void | Promise<void>) {
        const value = await create();
        if (dispose) disposers.push(() => dispose(value));
        return value;
      },
    },
    async dispose() {
      for (const dispose of disposers.splice(0).reverse()) await dispose();
    },
  };
}

async function hostContext(
  scope: PoServerHostService['scope'],
  directEvents: PoDirectEventBus = {
    publish: vi.fn(),
    subscribe: vi.fn(() => () => undefined),
    close: vi.fn(),
  },
) {
  const registered: MountedApi[] = [];
  const state = { disposed: 0 };
  const host: PoServerHostService = {
    scope,
    context: {
      locality: 'local',
      cwd: '/repo',
      environment: { SESSION_ONLY: 'runner', PO_SESSION_TEMP_DIR: sessionTemp },
      directEvents,
    } as unknown as PoServerHostService['context'],
    registerApi(api) {
      registered.push(api);
      // A scope's host wrapper and the plugin lifecycle both dispose a registration, which is idempotent.
      let live = true;
      return {
        mounted: true,
        dispose() {
          if (!live) return;
          live = false;
          state.disposed += 1;
        },
      };
    },
    registerMethod() {
      return { mounted: true, dispose() {} };
    },
    registerChannel() {
      return { mounted: true, dispose: () => undefined };
    },
    mounted() {
      return registered.map((api) => api.basePath);
    },
    mountedChannels() {
      return [];
    },
  };
  // A scope of one, as a host without a hub opens it: the plugin reads its store from here.
  const level = await PoServerScope.open(scope);
  scopes.push(level);
  // The platform publishes `po/fs` rooted at the session temporary folder.
  const node = createNodePlatform();
  const logs = vi.fn();
  const platform: PoPlatform = {
    ...node,
    env: () => node.env(sessionTemp),
    telemetry: {
      minimumLogLevel: 'debug',
      logger: Logger.make(({ message, fiber }) => logs(message, fiber.getRef(References.CurrentLogAnnotations))),
      tracer: Tracer.nativeTracer,
      endpointSource: 'none',
      flush: async () => undefined,
    },
  };
  await level.serve({ host, platform });
  return { context: level, host, registered, state, logs, notices: [] as string[] };
}

/** Installs the generated runner plugin; the returned cleanup rejects when its disposal reported a failure. */
async function apply(harness: { context: PoServerScope; notices: string[] }): Promise<() => Promise<void>> {
  const failures: string[] = [];
  await harness.context.install([runnerServerPlugin], {
    onNotice: (message) => harness.notices.push(message),
    onPackageFailed: (failure) => failures.push(failure.reason),
  });
  expect(failures).toEqual([]);
  return async () => {
    await harness.context.uninstall([runnerServerPlugin.name]);
    const failure = harness.notices.find((message) => message.includes('did not dispose'));
    if (failure !== undefined) throw new Error(failure);
  };
}

/** Optional contracts read by name, as a plugin scope resolves them. */
function scopeWith(values: Readonly<Record<string, unknown>>): Pick<PoServerScopeService, 'resolve' | 'follow'> {
  return {
    resolve: <T>(contract: PoServiceContract<T>) => values[contract.name] as T | undefined,
    follow: <T>(contract: PoServiceContract<T>, attach: (value: T) => (() => void) | void) => {
      const value = values[contract.name] as T | undefined;
      const cleanup = value === undefined ? undefined : attach(value);
      return () => cleanup?.();
    },
  };
}

async function headlessHostContext() {
  const directEvents: PoDirectEventBus = {
    publish: vi.fn(),
    subscribe: vi.fn(() => () => undefined),
    close: vi.fn(),
  };
  const server = await hostContext('session', directEvents);
  const execution = {
    cwd: '/repo',
    sessionId: 'session-a',
    selection: { preset: 'copilot', activeLayers: ['runner'], domains: [], modes: [] },
    toolContinuation: {
      admit: async ({ args }: { args: Record<string, unknown> }) => args,
      finalize: async ({ result }: { result: unknown }) => result,
    },
    client: { notify: vi.fn(), request: vi.fn(async () => undefined), setStatus: vi.fn() },
    session: {
      entries: () => [{ type: 'compaction', id: 'native-compact' }],
      appendCustomEntry: vi.fn(async () => undefined),
      appendMessage: vi.fn(async () => 'runner-evidence'),
      prompt: vi.fn(async () => undefined),
      admitMessage: vi.fn(async () => undefined),
      abort: vi.fn(async () => undefined),
      compact: vi.fn(async () => undefined),
      activity: vi.fn(async () => ({ hasPendingMessages: false, isIdle: true })),
    },
    shutdown: vi.fn(),
  } as unknown as PoHeadlessExecutionContext;
  let activity: PoHeadlessActivity | undefined;
  const headless = {
    context: execution,
    select: vi.fn(async () => undefined),
    registerTool: vi.fn(() => ({ dispose: vi.fn() })),
    registerCommand: vi.fn(() => ({ dispose: vi.fn() })),
    registerHook: vi.fn(() => ({ dispose: vi.fn() })),
    registerResource: vi.fn(() => ({ dispose: vi.fn() })),
    registerActivity: vi.fn((candidate: PoHeadlessActivity) => {
      activity = candidate;
      return { dispose: vi.fn() };
    }),
  } as unknown as PoHeadlessHostService;
  await server.context.bind(PoHeadlessHost, headless);
  return {
    context: server.context,
    notices: server.notices,
    logs: server.logs,
    execution,
    tool: (name: string) => {
      const registerTool = headless.registerTool as unknown as ReturnType<typeof vi.fn>;
      const found = registerTool.mock.calls.map(([tool]) => tool).find((tool) => tool.name === name);
      if (found === undefined) throw new Error(`${name} tool was not registered`);
      return found as { execute: (...args: unknown[]) => Promise<unknown> };
    },
    activity: () => {
      if (activity === undefined) throw new Error('runner activity was not registered');
      return activity;
    },
    directEvents,
  };
}

beforeEach(() => {
  sessionTemp = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-session-test-'));
  lifecycleMocks.container.paths.stateDirectory.mockReturnValue(
    path.join(sessionTemp, 'po-runner', 'session-a', 'runs'),
  );
  vi.clearAllMocks();
  lifecycleMocks.container.processControl.isAlive.mockReset().mockReturnValue(false);
  lifecycleMocks.container.lifeline.arm.mockReset().mockResolvedValue('/tmp/runner-lifeline.sock');
  lifecycleMocks.container.runnerRegistry.listAll.mockReset().mockResolvedValue([]);
  lifecycleMocks.container.runnerRegistry.list.mockReset().mockResolvedValue([]);
  lifecycleMocks.container.runnerRegistry.get.mockReset().mockResolvedValue(undefined);
});

afterEach(async () => {
  for (const scope of scopes.splice(0)) await scope.dispose();
  for (const host of hosts.splice(0)) await host.dispose();
  fs.rmSync(sessionTemp, { recursive: true, force: true });
});

describe('runnerServerPlugin', () => {
  it('declares its host and scope dependencies', async () => {
    expect(runnerServerPlugin.injects.session).toEqual(
      expect.arrayContaining([
        PO_SERVER_HOST_CONTRACT,
        PO_SERVER_SCOPE_CONTRACT,
        PO_HOST_RUNTIME_CONTRACT,
        PO_HOST_PROCESS_CONTRACT,
      ]),
    );
    const optional = [
      PO_HOST_NETWORK_CONTRACT,
      PO_HOST_REGISTRIES_CONTRACT,
      PO_MODULE_LOADER_CONTRACT,
      PO_HOST_TERMINAL_CONTRACT,
    ];
    expect(runnerServerPlugin.optionalHostCapabilities?.session).toEqual(optional);
    for (const contract of optional) expect(runnerServerPlugin.injects.session).not.toContain(contract);
  });

  it('registers the package API on the session scope', async () => {
    const harness = await hostContext('session');

    const dispose = await apply(harness);

    expect(harness.registered).toHaveLength(1);
    expect(typeof dispose).toBe('function');
  });

  it('unregisters the API when the host disposes the plugin', async () => {
    const harness = await hostContext('session');

    await (
      await apply(harness)
    )?.();

    expect(harness.state.disposed).toBe(1);
  });

  it('propagates runner shutdown failure through plugin cleanup', async () => {
    const harness = await headlessHostContext();
    const dispose = await apply(harness);
    await vi.waitFor(() => expect(lifecycleMocks.container.runnerRegistry.subscribe).toHaveBeenCalled());
    lifecycleMocks.stopRunnerProcess.mockResolvedValueOnce(false);
    lifecycleMocks.container.processControl.isAlive.mockReturnValue(true);
    await expect(dispose()).rejects.toThrow(/did not dispose/u);
    expect(lifecycleMocks.container.runnerRegistry.close).toHaveBeenCalledOnce();
  });

  it('registers nothing on the other scope', async () => {
    const harness = await hostContext('host');
    const scope = await PoServerScope.open('host');
    await scope.serve({ host: harness.host, platform: createNodePlatform() });

    expect(await scope.install([runnerServerPlugin])).toEqual([runnerServerPlugin.name]);

    expect(harness.registered).toEqual([]);
    await scope.dispose();
  });

  it('closes the shared lifeline observer via the host grant before host revocation across session teardown', async () => {
    const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
    const emit = (event: string, ...args: unknown[]) => {
      for (const listener of listeners.get(event) ?? []) listener(...args);
    };
    let connected = true;
    const sent: unknown[] = [];
    const disconnect = vi.fn(() => {
      connected = false;
    });
    const fakeChild = {
      pid: 9101,
      get connected() {
        return connected;
      },
      killed: false,
      exitCode: null,
      signalCode: null,
      stdin: null,
      stdout: null,
      stderr: null,
      kill: vi.fn(() => true),
      disconnect,
      unref: vi.fn(),
      unrefChannel: vi.fn(),
      send: vi.fn((message: unknown, callback?: (error: Error | null) => void) => {
        sent.push(message);
        callback?.(null);
        if (
          message &&
          typeof message === 'object' &&
          'generation' in message &&
          typeof (message as { generation?: unknown }).generation === 'string'
        ) {
          queueMicrotask(() => emit('message', { generation: (message as { generation: string }).generation }));
        }
        return true;
      }),
      on: vi.fn((event: string, listener: (...args: unknown[]) => void) => {
        const set = listeners.get(event) ?? new Set();
        set.add(listener);
        listeners.set(event, set);
        if (event === 'message') queueMicrotask(() => emit('message', 'ready'));
        return fakeChild;
      }),
      once: vi.fn((event: string, listener: (...args: unknown[]) => void) => {
        const wrapped = (...args: unknown[]) => {
          listeners.get(event)?.delete(wrapped);
          listener(...args);
        };
        const set = listeners.get(event) ?? new Set();
        set.add(wrapped);
        listeners.set(event, set);
        return fakeChild;
      }),
      off: vi.fn((event: string, listener: (...args: unknown[]) => void) => {
        listeners.get(event)?.delete(listener);
        return fakeChild;
      }),
    };
    const node = createNodePlatform();
    const spawnExtendedProcess = vi.fn(() => fakeChild);
    const platform: PoPlatform = {
      ...node,
      env: () => node.env(sessionTemp),
      hostRuntime: { ...node.hostRuntime, spawnExtendedProcess },
    };
    const makeHost = (scope: 'host' | 'workspace' | 'session', sessionId?: string): PoServerHostService => ({
      scope,
      registerApi: () => ({ mounted: true, dispose() {} }),
      registerChannel: () => ({ mounted: true, dispose() {} }),
      registerMethod: () => ({ mounted: true, dispose() {} }),
      mounted: () => [],
      mountedChannels: () => [],
      context: {
        scope,
        onNotice: () => undefined,
        cwd: '/repo',
        environment: { PO_SESSION_TEMP_DIR: sessionTemp, ...(sessionId ? { SESSION_ID: sessionId } : {}) },
        directEvents: {
          publish: vi.fn(),
          subscribe: vi.fn(() => () => undefined),
        } as unknown as PoDirectEventBus,
      },
    });
    const notices: string[] = [];
    const failures: string[] = [];
    const installOptions = {
      onNotice: (message: string) => notices.push(message),
      onPackageFailed: (failure: { reason: string }) => failures.push(failure.reason),
    };
    const hostScope = await PoServerScope.open('host');
    scopes.push(hostScope);
    await hostScope.serve({ host: makeHost('host'), platform });
    await hostScope.install([runnerServerPlugin], installOptions);
    expect(failures).toEqual([]);

    const workspaceScope = await PoServerScope.open('workspace', hostScope);
    await workspaceScope.serve({ host: makeHost('workspace'), platform });

    const sessionA = await PoServerScope.open('session', workspaceScope);
    await sessionA.serve({ host: makeHost('session', 'session-a'), platform });
    await sessionA.install([runnerServerPlugin], installOptions);
    expect(failures).toEqual([]);

    const sessionB = await PoServerScope.open('session', workspaceScope);
    await sessionB.serve({ host: makeHost('session', 'session-b'), platform });
    await sessionB.install([runnerServerPlugin], installOptions);
    expect(failures).toEqual([]);
    const calls = lifecycleMocks.createContainer.mock.calls;
    const observerA = (calls.at(-2)?.[0] as { lifelineObserver?: LifelineObserver } | undefined)?.lifelineObserver;
    const observerB = (calls.at(-1)?.[0] as { lifelineObserver?: LifelineObserver } | undefined)?.lifelineObserver;
    expect(observerA).toBeInstanceOf(LifelineObserver);
    expect(observerB).toBe(observerA);

    await observerA!.watch({
      sessionId: 'session-a',
      target: 'tcp://127.0.0.1:1',
      repository: '/repo',
      ownerPid: process.pid,
      generation: 'gen-a',
      marker: path.join(sessionTemp, '.owner'),
      environment: { PO_SESSION_TEMP_DIR: sessionTemp },
    });
    expect(spawnExtendedProcess).toHaveBeenCalledOnce();

    // Disposing session A revokes session A's grant before its finalizers, while the host grant stays live.
    await sessionA.dispose();
    expect(disconnect).not.toHaveBeenCalled();

    // Session B can still use the shared observer after session A's grant expired.
    await expect(observerB!.forget('gen-a')).resolves.toBeUndefined();
    expect(sent).toContainEqual({ forget: 'gen-a' });

    // Disposing the last session while the host is open disconnects the observer before host grant revocation.
    await sessionB.dispose();
    expect(disconnect).toHaveBeenCalledOnce();

    await hostScope.dispose();
    expect(notices.filter((message) => message.includes('did not dispose'))).toEqual([]);
  });
  it('installs and starts without waiting for runner supervision', async () => {
    let armLifeline!: (value: string) => void;
    lifecycleMocks.container.lifeline.arm.mockImplementationOnce(
      () => new Promise<string>((resolve) => (armLifeline = resolve)),
    );
    const harness = await headlessHostContext();
    const dispose = await apply(harness);
    const stop = await harness.activity().start(harness.execution);

    expect(lifecycleMocks.reconcileActiveRunners).not.toHaveBeenCalled();
    armLifeline('lifeline');
    // The session reconciles its own runners; the shared host reclaims what other owners left behind.
    await vi.waitFor(() =>
      expect(lifecycleMocks.reconcileActiveRunners).toHaveBeenCalledWith(
        expect.objectContaining({ startup: true, startupSessionId: 'session-a' }),
      ),
    );
    expect(lifecycleMocks.reconcileActiveRunners).toHaveBeenCalledWith(
      expect.not.objectContaining({ startupSessionId: expect.anything() }),
    );
    await stop();
    await (dispose as () => void | Promise<void>)?.();
  });
  it('provides the session-owned Bash tool to MCP plugins', async () => {
    const harness = await hostContext('session');
    const dispose = await apply(harness);

    expect(harness.context.resolve(RUNNER_SERVER_SCOPE_CONTRACT)?.tool).toBeDefined();

    await (dispose as () => void | Promise<void>)?.();
  });

  it('provides native package launches with the session lifeline and shutdown cleanup', async () => {
    const harness = await headlessHostContext();
    const dispose = await apply(harness);
    const launch = harness.context.resolve<PoRunnerLaunchService>(PO_RUNNER_LAUNCH_CONTRACT);
    expect(launch).toBeDefined();
    if (!launch) throw new Error('Native launch service was not bound.');
    const [record] = await lifecycleMocks.container.runnerRegistry.listBySession('session-a');
    lifecycleMocks.container.runnerRegistry.get.mockResolvedValue(record);
    lifecycleMocks.container.bashRunService.run.mockResolvedValue({
      kind: 'promoted',
      ...record,
      backend: 'native',
      reason: 'requested',
    });
    await expect(
      launch.start({ name: 'api', command: ['pnpm nx dev-start api'], cwd: '/repo', env: { SERVICE_PORT: '49123' } }),
    ).resolves.toMatchObject({ id: 'runner-a', backend: 'native' });
    expect(lifecycleMocks.container.lifeline.arm).toHaveBeenCalledWith('session-a');
    expect(lifecycleMocks.container.bashRunService.run).toHaveBeenCalledWith(
      expect.objectContaining({ backend: 'native', sessionId: 'session-a', env: { SERVICE_PORT: '49123' } }),
    );
    await dispose?.();
    expect(lifecycleMocks.stopRunnerProcess).toHaveBeenCalledWith(
      record,
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ intent: expect.objectContaining({ terminationReason: 'parent_session_cleanup' }) }),
      expect.anything(),
    );
    await expect(launch.start({ name: 'api', command: ['echo no'], cwd: '/repo' })).rejects.toThrow(
      /disposed|aborted/u,
    );
  });

  it('retains runner ownership across activation changes and cleans it on session disposal', async () => {
    const harness = await headlessHostContext();
    const dispose = await apply(harness);
    const activity = harness.activity();

    const firstStop = await activity.start(harness.execution);
    await vi.waitFor(() =>
      expect(harness.directEvents.publish).toHaveBeenCalledWith('runner_runs', 'session-a', {
        runs: [],
        sessionDirectory: '/repo',
      }),
    );
    expect(lifecycleMocks.container.paths.setSessionId).toHaveBeenCalledWith('session-a');
    expect(lifecycleMocks.container.paths.setSessionId.mock.invocationCallOrder[0]).toBeLessThan(
      lifecycleMocks.container.lifeline.arm.mock.invocationCallOrder[0]!,
    );
    expect(lifecycleMocks.reconcileActiveRunners).toHaveBeenCalledWith(
      expect.objectContaining({
        startup: true,
      }),
    );
    await vi.waitFor(() => expect(lifecycleMocks.container.runnerRegistry.subscribe).toHaveBeenCalledOnce());
    const notifyRegistry = lifecycleMocks.container.runnerRegistry.subscribe.mock.calls[0]![0];
    await firstStop();
    // Supervision runs in the background of activity start; let its publications settle.
    await new Promise((resolve) => setTimeout(resolve, 0));
    const publications = vi.mocked(harness.directEvents.publish).mock.calls.length;
    const [record] = await lifecycleMocks.container.runnerRegistry.listBySession('session-a');
    lifecycleMocks.container.runnerRegistry.listAll.mockResolvedValue([record!] as never);
    notifyRegistry();
    await vi.waitFor(() => expect(harness.directEvents.publish).toHaveBeenCalledTimes(publications + 1));

    expect(lifecycleMocks.stopRunnerProcess).not.toHaveBeenCalled();
    expect(lifecycleMocks.container.ptyHost.disposeAll).not.toHaveBeenCalled();
    expect(lifecycleMocks.container.lifeline.dispose).not.toHaveBeenCalled();
    expect(lifecycleMocks.container.runnerRegistry.close).not.toHaveBeenCalled();

    const secondStop = await activity.start(harness.execution);
    expect(lifecycleMocks.container.runnerRegistry.subscribe).toHaveBeenCalledOnce();
    expect(lifecycleMocks.createContainer).toHaveBeenCalledOnce();
    expect(lifecycleMocks.createContainer).toHaveBeenCalledWith({
      effects: expect.objectContaining({ run: expect.any(Function) }),
      cwd: '/repo',
      environment: { SESSION_ONLY: 'runner', PO_SESSION_TEMP_DIR: sessionTemp },
      platform: expect.objectContaining({
        path: expect.objectContaining({ join: expect.any(Function) }),
        fs: expect.objectContaining({ id: 'node:local' }),
        hostRuntime: expect.objectContaining({ spawnExtendedProcess: expect.any(Function) }),
        hostProcess: expect.objectContaining({ pid: expect.any(Number) }),
        hostNetwork: expect.objectContaining({ createLifelineServer: expect.any(Function) }),
        moduleLoader: expect.objectContaining({ resolve: expect.any(Function) }),
        hostTerminal: expect.objectContaining({ emitWarning: expect.any(Function) }),
      }),
      variables: expect.any(Function),
      settings: {},
      // Every session of the hub shares one registry connection through the host, and one lifeline observer.
      processRegistry: undefined,
      lifelineObserver: expect.any(LifelineObserver),
      // The server records finished runners; the per-command host loads no telemetry.
      telemetry: expect.objectContaining({ recordEvent: expect.any(Function) }),
    });
    expect(lifecycleMocks.container.lifeline.arm).toHaveBeenCalledOnce();
    await secondStop();

    expect(harness.logs).toHaveBeenCalledWith(['po_runner.session_started'], { outcome: 'started' });
    expect(harness.logs).toHaveBeenCalledWith(['po_runner.reconciled'], {
      'runner.reclaimed_count': 0,
      'runner.error_count': 0,
      outcome: 'completed',
    });
    harness.logs.mockImplementationOnce(() => {
      throw new Error('Logger unavailable');
    });
    await (dispose as () => void | Promise<void>)();
    expect(harness.logs).toHaveBeenLastCalledWith(['po_runner.session_finished'], { outcome: 'stopped' });

    expect(lifecycleMocks.stopRunnerProcess).toHaveBeenCalledOnce();
    expect(lifecycleMocks.container.runnerRegistry.complete).toHaveBeenCalledOnce();
    expect(lifecycleMocks.container.ptyHost.disposeAll).toHaveBeenCalledOnce();
    expect(lifecycleMocks.container.lifeline.dispose).toHaveBeenCalledOnce();
    expect(lifecycleMocks.container.runnerRegistry.close).toHaveBeenCalledOnce();
  });

  it.each([false, true])('keeps two project settings isolated for delayed results (log: %s)', async (useLog) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-settings-'));
    const roots = ['first', 'second'].map((name) => path.join(directory, name));
    for (const cwd of roots) fs.mkdirSync(path.join(cwd, '.pi'), { recursive: true });
    fs.writeFileSync(
      path.join(roots[0]!, '.pi/po-runner.json'),
      JSON.stringify({
        successMaxResultBytes: 500,
        maxResultLines: 6,
        headRatio: 0.8,
        errorPatterns: ['SPECIAL'],
        errorBudgetRatio: 0.5,
      }),
    );
    fs.writeFileSync(
      path.join(roots[1]!, '.pi/po-runner.json'),
      JSON.stringify({
        successMaxResultBytes: 100,
        maxResultLines: 2,
        headRatio: 0.2,
        errorPatterns: ['OTHER'],
      }),
    );
    const shared = localResources();
    const { directEvents, execution } = await headlessHostContext();
    const makeRoot = (cwd: string) => {
      return createRunnerServerRoot({
        path,
        effects: runnerEffectsForTest(),
        scope: scopeWith({ [PO_FS_SERVICE]: createNodePlatform().env(cwd) }),
        host: { context: { cwd, environment: { PO_SESSION_TEMP_DIR: path.join(cwd, 'session-temp') }, directEvents } },
        agent: { context: execution },
        resources: shared.resources,
      } as never);
    };
    const first = await makeRoot(roots[0]!);
    const output = Array.from({ length: 120 }, (_, i) => (i === 60 ? 'SPECIAL issue' : `line ${i}`)).join('\n');
    const logPath = path.join(directory, 'result.log');
    if (useLog) fs.writeFileSync(logPath, output);
    const completed = {
      kind: 'completed',
      id: 'result',
      name: 'fixture',
      logPath,
      output,
      exitCode: 0,
      signal: null,
      backend: 'native',
    };
    lifecycleMocks.container.bashRunService.run.mockResolvedValue(completed);
    const context = (await headlessHostContext()).execution;
    try {
      const before = await first.value.remoteTool.execute('a', { command: ['fixture'] }, undefined, undefined, context);
      let finish = (): void => {};
      lifecycleMocks.container.bashRunService.run.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = () => resolve(completed);
          }),
      );
      const pending = first.value.remoteTool.execute('b', { command: ['fixture'] }, undefined, undefined, context);
      await vi.waitFor(() => expect(lifecycleMocks.container.bashRunService.run).toHaveBeenCalledTimes(2));
      const second = await makeRoot(roots[1]!);
      try {
        finish();
        const after = await pending;
        const other = await second.value.remoteTool.execute(
          'c',
          { command: ['fixture'] },
          undefined,
          undefined,
          context,
        );
        expect(after.content).toEqual(before.content);
        expect(after.content[0]?.type === 'text' && after.content[0].text).toContain('SPECIAL issue');
        expect(other.content).not.toEqual(after.content);
      } finally {
        await second.onStop();
      }
    } finally {
      await first.onStop();
      await shared.dispose();
      setRunnerSettings({});
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it('routes server root warnings through the injected terminal without process.emitWarning and retains admission error semantics', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'po-runner-terminal-warning-'));
    fs.mkdirSync(path.join(directory, '.pi'), { recursive: true });
    fs.writeFileSync(path.join(directory, '.pi/po-runner.json'), '{ invalid json');
    const processWarning = vi.spyOn(process, 'emitWarning').mockImplementation(() => {});
    const emitWarning = vi.fn();
    const shared = localResources();
    const { directEvents, execution } = await headlessHostContext();
    const admitMessage = vi.fn(async () => {
      throw new Error('admission failed');
    });
    const notify = vi.fn(() => {
      throw new Error('notify failed');
    });
    const recordEvent = vi.fn(async () => {
      throw new Error('telemetry failed');
    });
    const root = await createRunnerServerRoot({
      path,
      effects: runnerEffectsForTest(),
      scope: scopeWith({
        [PO_FS_SERVICE]: createNodePlatform().env(directory),
        [PO_HOST_TERMINAL_CONTRACT.name]: { emitWarning },
      }),
      host: {
        context: {
          cwd: directory,
          environment: { PO_SESSION_TEMP_DIR: path.join(directory, 'session-temp') },
          directEvents,
        },
      },
      agent: {
        context: {
          ...execution,
          session: { ...execution.session, admitMessage },
          client: { ...execution.client, notify },
        },
      },
      telemetry: { recordEvent },
      resources: shared.resources,
    } as never);
    try {
      expect(emitWarning).toHaveBeenCalledWith(expect.stringContaining('po-runner.json:'));
      expect(processWarning).not.toHaveBeenCalled();

      lifecycleMocks.container.lifeline.arm.mockRejectedValueOnce(new Error('lifeline unavailable'));
      root.onStart?.();
      await vi.waitFor(() =>
        expect(emitWarning).toHaveBeenCalledWith(
          'Could not initialize headless runner supervision: Error: lifeline unavailable',
        ),
      );

      const warnRecord = {
        id: 'runner-warn',
        name: 'warn-job',
        pid: 4242,
        command: 'echo warn',
        cwd: directory,
        logPath: path.join(directory, 'runner-warn.log'),
        interactive: false,
        sessionId: 'session-a',
        startedAt: '2026-01-01T00:00:00.000Z',
        promoted: true,
        backend: 'native',
        hostPid: 7,
        state: 'completed',
      };
      lifecycleMocks.container.runnerRegistry.get.mockResolvedValue(warnRecord as never);
      lifecycleMocks.container.runnerRegistry.listAll.mockResolvedValue([warnRecord] as never);
      lifecycleMocks.container.paths.sweepHistoryAsync.mockResolvedValueOnce({ errors: ['history degraded'] } as never);
      lifecycleMocks.container.bashRunService.run.mockResolvedValueOnce({
        kind: 'promoted',
        id: 'runner-warn',
        name: 'warn-job',
        backend: 'native',
        reason: 'requested',
      });
      await root.supervised!.run('echo warn', new AbortController().signal);

      await vi.waitFor(() => expect(emitWarning).toHaveBeenCalledWith('history degraded'));
      await vi.waitFor(() =>
        expect(emitWarning).toHaveBeenCalledWith('Runner completion notice telemetry could not be recorded.'),
      );
      expect(admitMessage).toHaveBeenCalled();
      expect(notify).toHaveBeenCalledWith({ body: 'Error: admission failed', level: 'warning' });
      expect(recordEvent).toHaveBeenCalledWith('po_runner.completion_notice_failed', { outcome: 'failed' });
      expect(processWarning).not.toHaveBeenCalledWith(expect.stringContaining('po-runner.json:'));
      expect(processWarning).not.toHaveBeenCalledWith(
        'Could not initialize headless runner supervision: Error: lifeline unavailable',
      );
      expect(processWarning).not.toHaveBeenCalledWith('history degraded');
      expect(processWarning).not.toHaveBeenCalledWith('Runner completion notice telemetry could not be recorded.');
    } finally {
      await root.onStop();
      await shared.dispose();
      lifecycleMocks.container.runnerRegistry.get.mockReset();
      lifecycleMocks.container.runnerRegistry.listAll.mockResolvedValue([]);
      processWarning.mockRestore();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it('reports through the host once the access of the session itself has ended', async () => {
    const node = createNodePlatform();
    const hostWarning = vi.fn();
    const { directEvents, execution } = await headlessHostContext();
    const shared = localResources();
    const root = await createRunnerServerRoot({
      path,
      effects: runnerEffectsForTest(),
      fs: node.env(sessionTemp),
      terminal: {
        emitWarning: () => {
          throw new Error('Service access expired.');
        },
      },
      hostPlatform: { ...node, path, hostTerminal: { emitWarning: hostWarning } },
      scope: scopeWith({}),
      host: { context: { cwd: sessionTemp, environment: { PO_SESSION_TEMP_DIR: sessionTemp }, directEvents } },
      agent: { context: execution },
      resources: shared.resources,
    } as never);
    try {
      lifecycleMocks.container.lifeline.arm.mockRejectedValueOnce(new Error('late failure'));
      root.onStart?.();
      await vi.waitFor(() =>
        expect(hostWarning).toHaveBeenCalledWith(
          'Could not initialize headless runner supervision: Error: late failure',
        ),
      );
    } finally {
      await root.onStop();
      await shared.dispose();
    }
  });

  it('emits server root warnings through the real Node platform terminal', async () => {
    const processWarning = vi.spyOn(process, 'emitWarning').mockImplementation(() => {});
    lifecycleMocks.container.lifeline.arm.mockRejectedValueOnce(new Error('real platform lifeline unavailable'));
    const harness = await headlessHostContext();
    const dispose = await apply(harness);
    try {
      await vi.waitFor(() =>
        expect(processWarning).toHaveBeenCalledWith(
          'Could not initialize headless runner supervision: Error: real platform lifeline unavailable',
        ),
      );
    } finally {
      await dispose();
      processWarning.mockRestore();
    }
  });

  describe('retained publication lifecycle', () => {
    const runtimeHarness = (overrides: Partial<RunnerDependencies> = {}) => {
      const events: PoDirectEventBus = {
        publish: vi.fn(),
        subscribe: vi.fn(() => () => undefined),
        close: vi.fn(),
      };
      const runtime = createRunnerServerRuntime(
        runnerEffectsForTest(),
        { ...(lifecycleMocks.container as unknown as RunnerDependencies), ...overrides },
        stubHost(),
        events,
      );
      return { runtime, events };
    };

    it('publishes without activity activation and releases its feed only on disposal', async () => {
      const unsubscribe = vi.fn();
      lifecycleMocks.container.runnerRegistry.subscribe.mockReturnValueOnce(unsubscribe);
      const { runtime, events } = runtimeHarness();
      await runtime.ensureSession('session-a');
      await vi.waitFor(() => expect(events.publish).toHaveBeenCalled());
      const notify = lifecycleMocks.container.runnerRegistry.subscribe.mock.calls[0]![0];
      vi.mocked(events.publish).mockClear();
      const [record] = await lifecycleMocks.container.runnerRegistry.listBySession('session-a');
      lifecycleMocks.container.runnerRegistry.listAll.mockResolvedValue([record!] as never);
      notify();
      await vi.waitFor(() => expect(events.publish).toHaveBeenCalledOnce());
      await runtime.dispose();
      expect(unsubscribe).toHaveBeenCalledOnce();
      vi.mocked(events.publish).mockClear();
      notify();
      await expect(runtime.ensureSession('session-a')).rejects.toThrow('closing');
      expect(events.publish).not.toHaveBeenCalled();
      expect(lifecycleMocks.container.runnerRegistry.subscribe).toHaveBeenCalledOnce();
    });

    it('publishes queued sequences without a PID row and removes them after cancellation', async () => {
      const { runtime, events } = runtimeHarness({
        processRegistry: { ...registryStub(), listProcesses: async () => [] },
      });
      const { execution } = await headlessHostContext();
      const dependencies = lifecycleMocks.container as unknown as RunnerDependencies;
      const store = createRunnerSequenceStore(
        runnerEffectsForTest(),
        createNodePlatform().env(sessionTemp),
        path,
        new FakeRunnerPaths(sessionTemp),
        execution.sessionId,
      );
      const sequences = createRunnerSequenceService({
        effects: runnerEffectsForTest(),
        dependencies,
        store,
        sessionId: execution.sessionId,
        runWork: runtime.runWork,
        summarizeLog: vi.fn(),
        onChange: runtime.sequenceChanged,
        onWarning: vi.fn(),
      });
      runtime.setSequences(sequences);
      const grant = deferred<void>();
      lifecycleMocks.container.bashRunService.run.mockImplementationOnce(async (request: BashRunRequest) => {
        await request.onQueued!({ position: 1, buckets: ['prints'] }, request.signal!);
        await grant.promise;
        await request.onStarting?.();
        throw new Error('A stopped stage must not start');
      });
      try {
        await runtime.ensureSession(execution.sessionId);
        const handoff = await sequences.run({ command: ['printf queued'] }, execution, 'queued');
        const id = (handoff.details as { sequenceId: string }).sequenceId;
        await vi.waitFor(() =>
          expect(events.publish).toHaveBeenLastCalledWith('runner_runs', execution.sessionId, {
            runs: [],
            queuedSequences: [{ id, name: 'command-sequence', stageIndex: 0, queuedAt: expect.any(String) }],
          }),
        );
        await sequences.stop(id);
        grant.resolve();
        await vi.waitFor(() =>
          expect(events.publish).toHaveBeenLastCalledWith('runner_runs', execution.sessionId, { runs: [] }),
        );
        expect((await store.get(id))?.outcome).toBe('cancelled');
      } finally {
        grant.resolve();
        await runtime.dispose();
      }
    });

    it('does not republish a feed that has not changed', async () => {
      const { runtime, events } = runtimeHarness();
      await runtime.ensureSession('session-a');
      await vi.waitFor(() => expect(events.publish).toHaveBeenCalled());
      const notify = lifecycleMocks.container.runnerRegistry.subscribe.mock.calls[0]![0];
      vi.mocked(events.publish).mockClear();
      // Publications run one after another, so the first reads the unchanged feed and the second the new one.
      notify();
      const [record] = await lifecycleMocks.container.runnerRegistry.listBySession('session-a');
      lifecycleMocks.container.runnerRegistry.listAll.mockResolvedValue([record!] as never);
      notify();
      await vi.waitFor(() => expect(events.publish).toHaveBeenCalled());
      await runtime.dispose();
      expect(events.publish).toHaveBeenCalledExactlyOnceWith('runner_runs', 'session-a', {
        runs: [expect.objectContaining({ id: 'runner-a' })],
      });
    });
    it('leaves the shared housekeeping once it closes, so the host stops refreshing and sparing it', async () => {
      const detach = vi.fn();
      const host = { ...stubHost(), attach: vi.fn(() => detach) };
      const runtime = createRunnerServerRuntime(
        runnerEffectsForTest(),
        lifecycleMocks.container as unknown as RunnerDependencies,
        host,
        {
          publish: vi.fn(),
          subscribe: vi.fn(() => () => undefined),
          close: vi.fn(),
        },
      );
      await runtime.ensureSession('session-a');
      expect(host.attach).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sessionId: 'session-a' }));
      expect(detach).not.toHaveBeenCalled();
      await runtime.dispose();
      expect(detach).toHaveBeenCalledOnce();
    });

    it.each(['live stop failure', 'live stop success', 'stop exception'])(
      'rejects %s but stops other runners and tears down',
      async (failure) => {
        const { runtime } = runtimeHarness();
        await runtime.ensureSession('session-a');
        const [record] = await lifecycleMocks.container.runnerRegistry.listBySession('session-a');
        lifecycleMocks.container.runnerRegistry.listBySession.mockResolvedValueOnce([
          record!,
          { ...record!, id: 'runner-b', pid: 43 },
        ]);
        lifecycleMocks.container.processControl.isAlive.mockImplementation((pid) => pid === record!.pid);
        if (failure === 'stop exception') {
          lifecycleMocks.stopRunnerProcess.mockRejectedValueOnce(new Error('stop unavailable'));
        } else {
          lifecycleMocks.stopRunnerProcess.mockResolvedValueOnce(failure === 'live stop success');
        }
        const disposal = runtime.dispose();
        await expect(disposal).rejects.toBeInstanceOf(AggregateError);
        expect(runtime.dispose()).toBe(disposal);
        await expect(runtime.dispose()).rejects.toBeInstanceOf(AggregateError);
        expect(lifecycleMocks.stopRunnerProcess).toHaveBeenCalledTimes(2);
        expect(lifecycleMocks.container.runnerRegistry.complete).toHaveBeenCalledExactlyOnceWith(
          'runner-b',
          expect.objectContaining({ reason: 'stopped' }),
          'session-a',
        );
        expect(lifecycleMocks.container.ptyHost.disposeAll).toHaveBeenCalledOnce();
        expect(lifecycleMocks.container.lifeline.dispose).toHaveBeenCalledOnce();
        expect(lifecycleMocks.container.runnerRegistry.close).toHaveBeenCalledOnce();
      },
    );

    it('rejects an unknown registry state and still attempts every teardown', async () => {
      const { runtime } = runtimeHarness();
      await runtime.ensureSession('session-a');
      lifecycleMocks.container.runnerRegistry.listBySession.mockRejectedValueOnce(new Error('registry unavailable'));
      lifecycleMocks.container.ptyHost.disposeAll.mockRejectedValueOnce(new Error('pty teardown failed'));
      lifecycleMocks.container.lifeline.dispose.mockImplementationOnce(() => {
        throw new Error('lifeline failed');
      });
      await expect(runtime.dispose()).rejects.toBeInstanceOf(AggregateError);
      expect(lifecycleMocks.stopRunnerProcess).not.toHaveBeenCalled();
      expect(lifecycleMocks.container.ptyHost.disposeAll).toHaveBeenCalledOnce();
      expect(lifecycleMocks.container.lifeline.dispose).toHaveBeenCalledOnce();
      expect(lifecycleMocks.container.runnerRegistry.close).toHaveBeenCalledOnce();
    });

    it.each([false, true])('completes shutdown when stop returns %s and the process is gone', async (stopped) => {
      const { runtime } = runtimeHarness();
      await runtime.ensureSession('session-a');
      lifecycleMocks.stopRunnerProcess.mockResolvedValueOnce(stopped);
      lifecycleMocks.container.processControl.isAlive.mockReturnValueOnce(false);
      await expect(runtime.dispose()).resolves.toBeUndefined();
      expect(lifecycleMocks.container.runnerRegistry.complete).toHaveBeenCalledOnce();
      expect(lifecycleMocks.container.ptyHost.disposeAll).toHaveBeenCalledOnce();
      expect(lifecycleMocks.container.lifeline.dispose).toHaveBeenCalledOnce();
      expect(lifecycleMocks.container.runnerRegistry.close).toHaveBeenCalledOnce();
    });

    it('waits for asynchronous exit after a successful stop before completing the runner', async () => {
      const { runtime } = runtimeHarness();
      await runtime.ensureSession('session-a');
      lifecycleMocks.container.processControl.isAlive.mockReturnValueOnce(true).mockReturnValueOnce(false);
      const disposal = runtime.dispose();
      await vi.waitFor(() => expect(lifecycleMocks.container.processControl.isAlive).toHaveBeenCalled());
      expect(lifecycleMocks.container.runnerRegistry.complete).not.toHaveBeenCalled();
      await expect(disposal).resolves.toBeUndefined();
      expect(lifecycleMocks.container.processControl.isAlive).toHaveBeenCalledTimes(2);
      expect(lifecycleMocks.container.runnerRegistry.complete).toHaveBeenCalledOnce();
    });

    it('closes an unused runtime without opening its registry and omits recovery without an agent', async () => {
      const { runtime } = runtimeHarness();
      await runtime.recoverCompaction({ status: 'completed', entryId: 'native-compact' });
      await runtime.dispose();
      await runtime.dispose();
      expect(lifecycleMocks.container.runnerRegistry.close).not.toHaveBeenCalled();
      expect(lifecycleMocks.container.lifeline.arm).not.toHaveBeenCalled();
    });

    it('rejects a different session and an unarmed lifeline', async () => {
      const { runtime } = runtimeHarness();
      lifecycleMocks.container.lifeline.arm.mockResolvedValueOnce(undefined as unknown as string);
      await expect(runtime.ensureSession('session-a')).rejects.toThrow('Could not arm');
      expect(() => runtime.ensureSession('session-b')).toThrow('belongs to session session-a');
      await runtime.dispose();
    });

    it('allows an explicit retry after failed initialization', async () => {
      const { runtime } = runtimeHarness();
      lifecycleMocks.container.lifeline.arm.mockRejectedValueOnce(new Error('arm failed'));
      await expect(runtime.ensureSession('session-a')).rejects.toThrow('arm failed');
      expect(lifecycleMocks.container.runnerRegistry.subscribe).not.toHaveBeenCalled();
      await runtime.ensureSession('session-a');
      expect(lifecycleMocks.container.lifeline.arm).toHaveBeenCalledTimes(2);
      expect(lifecycleMocks.container.runnerRegistry.subscribe).toHaveBeenCalledOnce();
      await runtime.dispose();
    });

    it('does not resurrect publication when initialization finishes during disposal', async () => {
      const { runtime, events } = runtimeHarness();
      let arm = (_path: string): void => undefined;
      lifecycleMocks.container.lifeline.arm.mockImplementationOnce(
        () =>
          new Promise<string>((resolve) => {
            arm = resolve;
          }),
      );
      const initialization = runtime.ensureSession('session-a');
      await vi.waitFor(() => expect(lifecycleMocks.container.lifeline.arm).toHaveBeenCalledOnce());
      const disposal = runtime.dispose();
      arm('/tmp/lifeline');
      await initialization;
      await disposal;
      expect(lifecycleMocks.container.runnerRegistry.subscribe).not.toHaveBeenCalled();
      expect(events.publish).not.toHaveBeenCalled();
      expect(lifecycleMocks.container.runnerRegistry.close).toHaveBeenCalledOnce();
    });

    it('drains publication before closing the registry', async () => {
      const { runtime } = runtimeHarness();
      let finish = (): void => undefined;
      lifecycleMocks.container.runnerRegistry.listAll.mockResolvedValueOnce([]).mockImplementationOnce(
        () =>
          new Promise<[]>((resolve) => {
            finish = () => resolve([]);
          }),
      );
      await runtime.ensureSession('session-a');
      const disposal = runtime.dispose();
      await Promise.resolve();
      expect(lifecycleMocks.container.runnerRegistry.close).not.toHaveBeenCalled();
      finish();
      await disposal;
      expect(lifecycleMocks.container.runnerRegistry.close).toHaveBeenCalledOnce();
    });
  });

  describe('native compaction recovery', () => {
    const fixture = async (statusPollMs?: number) => {
      const harness = await headlessHostContext();
      const events = harness.directEvents;
      const runtime = createRunnerServerRuntime(
        runnerEffectsForTest(),
        lifecycleMocks.container as unknown as RunnerDependencies,
        realHost(statusPollMs),
        events,
        undefined,
        harness.execution,
      );
      await runtime.ensureSession('session-a');
      return { runtime, execution: harness.execution };
    };
    it('only appends active session runners after completed compaction without admission', async () => {
      const { runtime, execution } = await fixture();
      try {
        await runtime.recoverCompaction({ status: 'failed' });
        await runtime.recoverCompaction({ status: 'aborted' });
        await runtime.recoverCompaction({ status: 'completed', entryId: 'unmatched' });
        await runtime.recoverCompaction({ status: 'completed' });
        expect(execution.session.appendMessage).not.toHaveBeenCalled();
        await runtime.recoverCompaction({ status: 'completed', entryId: 'native-compact' });
        expect(execution.session.appendMessage).toHaveBeenCalledWith(
          expect.objectContaining({
            type: 'po-runner-compaction',
            display: false,
            details: { sessionId: 'session-a', runnerIds: ['runner-a'] },
          }),
        );
        await runtime.recoverCompaction({ status: 'completed', entryId: 'native-compact' });
        expect(execution.session.appendMessage).toHaveBeenCalledOnce();
        expect(execution.session.admitMessage).not.toHaveBeenCalled();
      } finally {
        await runtime.dispose();
      }
      await runtime.recoverCompaction({ status: 'completed', entryId: 'native-compact' });
      expect(execution.session.appendMessage).toHaveBeenCalledOnce();
    });
    it('reports degraded startup diagnostics and retains periodic reconciliation', async () => {
      const warning = vi.spyOn(process, 'emitWarning').mockImplementation(() => {});
      lifecycleMocks.reconcileActiveRunners.mockResolvedValueOnce({
        reclaimed: [],
        errors: ['reconcile degraded'],
      } as never);
      lifecycleMocks.container.paths.sweepHistoryAsync.mockResolvedValueOnce({ errors: ['history degraded'] } as never);
      // A short pass, so the test need not wait out the production interval.
      const { runtime } = await fixture(100);
      try {
        expect(warning).toHaveBeenCalledWith('reconcile degraded');
        expect(warning).toHaveBeenCalledWith('history degraded');
        // The shared host's loop goes on reconciling this session's own runners after startup.
        await vi.waitFor(
          () =>
            expect(lifecycleMocks.reconcileActiveRunners).toHaveBeenCalledWith(
              expect.objectContaining({ startup: false, active: expect.any(Array) }),
            ),
          { timeout: 1200 },
        );
      } finally {
        await runtime.dispose();
        warning.mockRestore();
      }
    });

    it('counts explicitly rooted child runners and clears native status on disposal', async () => {
      lifecycleMocks.container.runnerRegistry.list.mockResolvedValue([
        { rootSessionId: 'session-a', sessionId: 'child' },
        { rootSessionId: 'other-root', sessionId: 'other-child' },
      ] as never);
      const { runtime, execution } = await fixture();
      await vi.waitFor(() =>
        expect(execution.client.setStatus).toHaveBeenCalledWith('po-runner-runners', 'Runners 1 ●'),
      );
      await runtime.dispose();
      expect(execution.client.setStatus).toHaveBeenLastCalledWith('po-runner-runners', undefined);
    });

    it('advisory registry failure and no active runners omit recovery', async () => {
      const { runtime, execution } = await fixture();
      try {
        lifecycleMocks.container.runnerRegistry.listBySession.mockRejectedValueOnce(new Error('registry unavailable'));
        await expect(
          runtime.recoverCompaction({ status: 'completed', entryId: 'native-compact' }),
        ).resolves.toBeUndefined();
        lifecycleMocks.container.runnerRegistry.listBySession.mockResolvedValueOnce([]);
        await runtime.recoverCompaction({ status: 'completed', entryId: 'native-compact' });
        expect(execution.session.appendMessage).not.toHaveBeenCalled();
      } finally {
        await runtime.dispose();
      }
    });
  });

  describe('background runner wake-up', () => {
    const runner = {
      id: 'runner-b',
      name: 'build',
      pid: 43,
      command: 'sleep 5',
      cwd: '/repo',
      logPath: '/tmp/build.log',
      interactive: false,
      sessionId: 'session-a',
      startedAt: '2026-08-07T00:00:00.000Z',
      promoted: true,
      backend: 'native',
      hostPid: 7,
    };
    it.each(['delayed', 'rejected'])('retains terminal ownership during %s completion admission', async (admission) => {
      const events: PoDirectEventBus = { publish: vi.fn(), subscribe: vi.fn(() => () => undefined), close: vi.fn() };
      let accept = (): void => undefined;
      const wake = vi.fn(
        () =>
          new Promise<void>((resolve) => {
            accept = resolve;
          }),
      );
      if (admission === 'rejected') wake.mockRejectedValueOnce(new Error('temporarily unavailable'));
      const runtime = createRunnerServerRuntime(
        runnerEffectsForTest(),
        lifecycleMocks.container as unknown as RunnerDependencies,
        stubHost(),
        events,
        wake,
      );
      let provider: BackgroundWorkProvider | undefined;
      const detachBackground = runtime.attachBackgroundWork({
        generation: 'test',
        snapshot: () => ({ items: [], errors: [] }),
        register(candidate: BackgroundWorkProvider) {
          provider = candidate;
          return { provider: candidate.provider, generation: 'test', update: vi.fn(), dispose: vi.fn() };
        },
      } as unknown as PoBackgroundWorkService);
      lifecycleMocks.container.runnerRegistry.get.mockResolvedValue({ ...runner, state: 'completed' });
      lifecycleMocks.container.runnerRegistry.listAll.mockResolvedValue([
        { ...runner, backend: 'native', state: 'completed' },
      ]);
      try {
        await runtime.ensureSession('session-a');
        runtime.watchRunner(runner.id);
        await vi.waitFor(() => expect(wake).toHaveBeenCalled());
        await vi.waitFor(() =>
          expect(provider?.listActiveWork()).toEqual([
            { id: runner.id, sessionId: runner.sessionId, label: runner.name },
          ]),
        );
        if (admission === 'rejected') await vi.waitFor(() => expect(wake).toHaveBeenCalledTimes(2), { timeout: 2_000 });
        accept();
        await vi.waitFor(() => expect(provider?.listActiveWork()).toEqual([]));
      } finally {
        accept();
        await runtime.dispose();
        detachBackground();
        lifecycleMocks.container.runnerRegistry.get.mockReset();
        lifecycleMocks.container.runnerRegistry.listAll.mockResolvedValue([]);
      }
    });

    it('reports an unwatched running runner as a service and a watched one as awaited', async () => {
      const events: PoDirectEventBus = { publish: vi.fn(), subscribe: vi.fn(() => () => undefined), close: vi.fn() };
      const runtime = createRunnerServerRuntime(
        runnerEffectsForTest(),
        lifecycleMocks.container as unknown as RunnerDependencies,
        stubHost(),
        events,
        vi.fn(async () => undefined),
      );
      let provider: BackgroundWorkProvider | undefined;
      const detachBackground = runtime.attachBackgroundWork({
        generation: 'test',
        snapshot: () => ({ items: [], errors: [] }),
        register(candidate: BackgroundWorkProvider) {
          provider = candidate;
          return { provider: candidate.provider, generation: 'test', update: vi.fn(), dispose: vi.fn() };
        },
      } as unknown as PoBackgroundWorkService);
      // Not promoted: startup re-watches retained promotions, so this one starts unwatched.
      const running: RunnerRecord = { ...runner, backend: 'native', state: 'running', promoted: false };
      lifecycleMocks.container.runnerRegistry.get.mockResolvedValue(running);
      lifecycleMocks.container.runnerRegistry.listAll.mockResolvedValue([running]);
      const item = { id: runner.id, sessionId: runner.sessionId, label: runner.name };
      try {
        await runtime.ensureSession('session-a');
        await vi.waitFor(() => expect(provider?.listActiveWork()).toEqual([{ ...item, status: 'service' }]));
        runtime.watchRunner(runner.id);
        await vi.waitFor(() => expect(provider?.listActiveWork()).toEqual([{ ...item, status: 'running' }]));
      } finally {
        await runtime.dispose();
        detachBackground();
        lifecycleMocks.container.runnerRegistry.get.mockReset();
        lifecycleMocks.container.runnerRegistry.listAll.mockResolvedValue([]);
      }
    });
    const promote = async (remote = false) => {
      const harness = await headlessHostContext();
      let notifyRegistry = (): void => undefined;
      lifecycleMocks.container.runnerRegistry.subscribe.mockImplementationOnce(() => () => undefined);
      // A remote run is never watched, so it must not queue the watcher's subscription or first read.
      if (!remote) {
        lifecycleMocks.container.runnerRegistry.subscribe.mockImplementationOnce((listener) => {
          notifyRegistry = listener;
          return () => undefined;
        });
        lifecycleMocks.container.runnerRegistry.get.mockResolvedValueOnce({ ...runner, state: 'running' });
      }
      const runtime = createRunnerServerRuntime(
        runnerEffectsForTest(),
        lifecycleMocks.container as unknown as RunnerDependencies,
        stubHost(),
        harness.directEvents,
        async (content, requestId, notice) => {
          await harness.execution.session.admitMessage!(
            { type: 'po-runner-finished', text: content, display: true, details: { notice } },
            'steer',
            requestId,
          );
        },
      );
      await runtime.ensureSession('session-a');
      if (!remote) {
        runtime.watchRunner(runner.id);
        await vi.waitFor(() => expect(lifecycleMocks.container.runnerRegistry.get).toHaveBeenCalledOnce());
      }
      const dispose = () => runtime.dispose();
      const finish = (duplicate = true) => {
        lifecycleMocks.container.runnerRegistry.get.mockResolvedValue({
          ...runner,
          state: 'completed',
          exit: { reason: 'completed', code: 0, signal: null, finishedAt: '2026-08-07T00:00:05.000Z' },
        });
        notifyRegistry();
        if (duplicate) notifyRegistry();
      };
      return { harness, dispose, finish };
    };

    it('recovers an undelivered exit but skips services and delivered history', async () => {
      const registry = lifecycleMocks.container.runnerRegistry;
      const pending = { ...runner, state: 'completed', wakePending: true };
      registry.listAll.mockResolvedValue([
        { ...runner, id: 'service', state: 'running', wakePending: false },
        { ...runner, id: 'history', state: 'completed', wakePending: false },
        pending,
      ] as never);
      registry.get.mockResolvedValue(pending as never);
      const acknowledgeWake = vi.fn(async () => undefined);
      const wake = vi.fn(async () => undefined);
      const runtime = createRunnerServerRuntime(
        runnerEffectsForTest(),
        {
          ...lifecycleMocks.container,
          runnerRegistry: { ...registry, acknowledgeWake },
        } as unknown as RunnerDependencies,
        stubHost(),
        { publish: vi.fn(), subscribe: vi.fn(() => () => undefined), close: vi.fn() },
        wake,
      );
      try {
        await runtime.ensureSession('session-a');
        await vi.waitFor(() => expect(acknowledgeWake).toHaveBeenCalledWith(runner.id, runner.sessionId));
        expect(wake).toHaveBeenCalledOnce();
        expect(registry.get).toHaveBeenCalledOnce();
      } finally {
        await runtime.dispose();
        registry.get.mockReset();
        registry.listAll.mockResolvedValue([]);
      }
    });

    it('reports a promoted runner completed during startup reconciliation once', async () => {
      const harness = await headlessHostContext();
      const retained = { ...runner, state: 'running' };
      lifecycleMocks.container.runnerRegistry.listAll.mockImplementation(async () => [retained] as never);
      lifecycleMocks.container.runnerRegistry.get.mockImplementation(async () => retained);
      lifecycleMocks.reconcileActiveRunners.mockImplementationOnce(async () => {
        retained.state = 'completed';
        return { reclaimed: [runner.id], errors: [] } as never;
      });
      const runtime = createRunnerServerRuntime(
        runnerEffectsForTest(),
        lifecycleMocks.container as unknown as RunnerDependencies,
        stubHost(),
        harness.directEvents,
        async (content, requestId) => {
          await harness.execution.session.admitMessage!(
            { type: 'po-runner-finished', text: content },
            'steer',
            requestId,
          );
        },
      );
      try {
        await runtime.ensureSession('session-a');
        await vi.waitFor(() => expect(harness.execution.session.admitMessage).toHaveBeenCalledOnce());
        await runtime.activity.start(harness.execution);
        for (const [listener] of lifecycleMocks.container.runnerRegistry.subscribe.mock.calls) listener();
        await Promise.resolve();
        expect(harness.execution.session.admitMessage).toHaveBeenCalledOnce();
      } finally {
        await runtime.dispose();
      }
    });

    it('reclaims its own and orphaned runners but never a live sibling session sharing the registry', async () => {
      const actual = await vi.importActual<typeof import('../../../src/services/reconcile')>(
        '../../../src/services/reconcile',
      );
      lifecycleMocks.reconcileActiveRunners.mockImplementation(actual.reconcileActiveRunners as never);
      const records = [
        {
          ...runner,
          id: 'sibling',
          cwd: '/first-project',
          sessionId: 'session-a',
          hostPid: process.pid,
          state: 'running',
        },
        {
          ...runner,
          id: 'owned',
          pid: 44,
          cwd: '/second-project',
          sessionId: 'session-b',
          hostPid: process.pid,
          state: 'running',
        },
        { ...runner, id: 'orphan', pid: 45, sessionId: 'session-c', hostPid: 999, state: 'running' },
      ];
      const live = new Set([process.pid, ...records.map((record) => record.pid)]);
      const stop = vi.fn(async (pid: number) => {
        live.delete(pid);
        return true;
      });
      const registry = {
        ...lifecycleMocks.container.runnerRegistry,
        list: async () => records,
        listAll: async (id: string) => records.filter((record) => record.sessionId === id),
        listBySession: async (id: string) => records.filter((record) => record.sessionId === id),
        get: async (id: string) => records.find((record) => record.id === id),
        requestTermination: vi.fn(async (_id: string, _intent?: unknown, _sessionId?: string) => {}),
        complete: vi.fn(async () => {}),
      };
      const runtime = createRunnerServerRuntime(
        runnerEffectsForTest(),
        {
          ...lifecycleMocks.container,
          runnerRegistry: registry,
          launcher: { stop },
          rmuxBackend: {},
          processControl: { isAlive: (pid: number) => live.has(pid) },
        } as unknown as RunnerDependencies,
        realHost(),
        (await headlessHostContext()).directEvents,
      );
      try {
        await runtime.ensureSession('session-b');
        // The session's startup reclaims what its previous runtime left; the host, a dead owner's runner.
        await vi.waitFor(() =>
          expect(registry.complete).toHaveBeenCalledWith('orphan', expect.anything(), 'session-c'),
        );
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(registry.complete).toHaveBeenCalledWith('owned', expect.anything(), 'session-b');
        // Each exactly once, and never the live sibling.
        expect(registry.requestTermination.mock.calls.map(([id]) => id).sort()).toEqual(['orphan', 'owned']);
        expect(stop).toHaveBeenCalledTimes(2);
      } finally {
        await runtime.dispose();
        lifecycleMocks.reconcileActiveRunners.mockReset().mockResolvedValue({ reclaimed: [], errors: [] } as never);
      }
    });

    it('steers the agent exactly once when a runner it promoted exits', async () => {
      const { harness, dispose, finish } = await promote();
      expect(harness.execution.session.admitMessage).not.toHaveBeenCalled();

      finish();

      await vi.waitFor(() => expect(harness.execution.session.admitMessage).toHaveBeenCalled());
      expect(harness.execution.session.admitMessage).toHaveBeenCalledOnce();
      expect(harness.execution.session.admitMessage).toHaveBeenCalledWith(
        {
          type: 'po-runner-finished',
          text: expect.stringContaining('Background runner build exited: completed, exit code 0.'),
          display: true,
          // The transcript shows this one line as an event, not the model's text as a user bubble.
          details: { notice: 'Background runner build finished · exit 0' },
        },
        'steer',
        `runner-finished:${JSON.stringify(['session-a', runner.id])}`,
      );
      await dispose();
    });

    it('never wakes the local agent for a runner promoted by a remote MCP call', async () => {
      const { harness, dispose } = await promote(true);
      await new Promise((resolve) => setTimeout(resolve, 50));
      // Two subscriptions mean the watcher started; the remote path must only open runner updates.
      expect(lifecycleMocks.container.runnerRegistry.subscribe).toHaveBeenCalledOnce();
      expect(lifecycleMocks.container.runnerRegistry.get).not.toHaveBeenCalled();
      expect(harness.execution.session.admitMessage).not.toHaveBeenCalled();
      await dispose();
    });

    it.each(['throw', 'reject'])('retries %s admission failures without registry events', async (failure) => {
      const { harness, dispose, finish } = await promote();
      const admit = vi.mocked(harness.execution.session.admitMessage!);
      admit.mockImplementationOnce(() => {
        if (failure === 'throw') throw new Error('temporarily unavailable');
        return Promise.reject(new Error('temporarily unavailable'));
      });
      // Only the first scan should run before the independent retry timer.
      finish(false);
      await vi.waitFor(() => expect(admit).toHaveBeenCalled());
      await vi.waitFor(() => expect(admit).toHaveBeenCalledTimes(2), { timeout: 2_000 });
      await dispose();
    });

    it('reuses the completion identity after an ambiguous admission failure', async () => {
      const { harness, dispose, finish } = await promote();
      const admit = vi.mocked(harness.execution.session.admitMessage!);
      // Acceptance can precede a failed receipt write. The next scan must reuse its identity.
      admit.mockRejectedValueOnce(new Error('receipt write failed'));
      try {
        finish();
        await vi.waitFor(() => expect(admit).toHaveBeenCalledTimes(2));
        expect(admit.mock.calls[0]![2]).toBe(`runner-finished:${JSON.stringify(['session-a', runner.id])}`);
        expect(admit.mock.calls[1]).toEqual(admit.mock.calls[0]);
      } finally {
        await dispose();
      }
    });

    it('drains delayed admission before releasing runner resources', async () => {
      const { harness, dispose, finish } = await promote();
      let accept = (): void => undefined;
      vi.mocked(harness.execution.session.admitMessage!).mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            accept = resolve;
          }),
      );
      finish();
      await vi.waitFor(() => expect(harness.execution.session.admitMessage).toHaveBeenCalledOnce());
      const closing = dispose();
      await Promise.resolve();
      expect(lifecycleMocks.container.runnerRegistry.close).not.toHaveBeenCalled();
      accept();
      await closing;
      expect(harness.execution.session.admitMessage).toHaveBeenCalledOnce();
      expect(lifecycleMocks.container.runnerRegistry.close).toHaveBeenCalledOnce();
    });

    it('does not start a turn for runners that session cleanup stops', async () => {
      const { harness, dispose, finish } = await promote();

      await dispose();
      finish();
      await new Promise((resolve) => setTimeout(resolve, 20));

      expect(harness.execution.session.admitMessage).not.toHaveBeenCalled();
      expect(lifecycleMocks.container.runnerRegistry.get).toHaveBeenCalledOnce();
      // finish() queued a completed record nobody read; drop it so it cannot leak into later tests.
      lifecycleMocks.container.runnerRegistry.get.mockReset();
    });
  });
});

describe('trusted owner routing', () => {
  type Resources = Parameters<typeof createRunnerServerRoot>[0]['resources'];

  interface MountedSession {
    root: Awaited<ReturnType<typeof createRunnerServerRoot>>;
    launch: PoRunnerLaunchService;
    routed: RunnerLaunchOperations;
  }

  /** Sessions of one hub running one build share values by key, as the hub's store does. */
  function hub() {
    const values = new Map<string, unknown>();
    const disposers: (() => void | Promise<void>)[] = [];
    const resources = {
      async acquire<T>(key: unknown, create: () => T | Promise<T>, dispose?: (value: T) => void | Promise<void>) {
        const id = JSON.stringify(key);
        if (values.has(id)) return values.get(id) as T;
        const value = await create();
        values.set(id, value);
        if (dispose) disposers.push(() => dispose(value));
        return value;
      },
    } as unknown as Resources;
    return {
      resources,
      /** The shared housekeeping this hub's sessions registered with. */
      host: () => values.get(JSON.stringify(['runner-host'])) as RunnerHost,
      async dispose() {
        for (const dispose of disposers.splice(0).reverse()) await dispose();
      },
    };
  }

  const hubs: ReturnType<typeof hub>[] = [];
  const mounted: MountedSession[] = [];

  async function mountSession(
    shared: ReturnType<typeof hub>,
    sessionId: string,
    options: {
      workflowOwner?: string;
      environment?: Record<string, string>;
      stopCodemode?: () => void;
      complete?: (message: unknown, id: string) => Promise<void>;
    } = {},
  ): Promise<MountedSession> {
    const { directEvents, execution } = await headlessHostContext();
    const scope = scopeWith({
      [PO_FS_SERVICE]: createNodePlatform().env(sessionTemp),
      [PO_CODEMODE_CONTRACT.name]: options.stopCodemode && { register: () => ({ dispose: options.stopCodemode }) },
      ...(options.workflowOwner === undefined
        ? {}
        : {
            [PO_WORKFLOW_CONTEXT_SERVICE]: {
              run: { runId: 'run-a', ownerSessionId: options.workflowOwner, runKey: 'key', registryWorkspace: '/repo' },
            },
          }),
    });
    const root = await createRunnerServerRoot({
      path,
      effects: runnerEffectsForTest(),
      scope,
      host: {
        context: {
          cwd: '/repo',
          environment: { PO_SESSION_TEMP_DIR: sessionTemp, ...options.environment },
          directEvents,
        },
      },
      agent: {
        context: { ...execution, sessionId, session: { ...execution.session, bindCompletion: () => options.complete } },
      },
      resources: shared.resources,
    } as never);
    const launch = root.launch;
    if (!launch?.forOwner) throw new Error('Native launch service was not bound with forOwner.');
    const session = { root, launch, routed: launch.forOwner() };
    mounted.push(session);
    return session;
  }

  const record = (sessionId: string): RunnerRecord => ({
    id: 'runner-a',
    name: 'api',
    pid: 42,
    command: 'pnpm nx dev-start api',
    cwd: '/repo',
    logPath: '/tmp/api.log',
    interactive: false,
    sessionId,
    startedAt: '2026-08-07T00:00:00.000Z',
    state: 'running',
    promoted: true,
    backend: 'native',
    hostPid: 7,
  });

  const promoteFor = (sessionId: string) => {
    const owned = record(sessionId);
    lifecycleMocks.container.runnerRegistry.get.mockResolvedValue(owned);
    lifecycleMocks.container.runnerRegistry.listBySession.mockResolvedValue([owned] as never);
    lifecycleMocks.container.bashRunService.run.mockResolvedValue({
      kind: 'promoted',
      ...owned,
      backend: 'native',
      reason: 'requested',
    });
    return owned;
  };

  const input = { name: 'api', command: ['pnpm nx dev-start api'] as [string], cwd: '/repo', wakeOnExit: true };

  const arrangeHub = () => {
    const shared = hub();
    hubs.push(shared);
    return shared;
  };

  afterEach(async () => {
    try {
      for (const session of mounted.splice(0)) await session.root.onStop();
    } finally {
      for (const shared of hubs.splice(0)) await shared.dispose();
    }
  });

  it('reports a promoted command through its session-bound completion identity', async () => {
    const complete = vi.fn(async () => undefined);
    const { root } = await mountSession(arrangeHub(), 'owner', { complete });
    promoteFor('owner');
    await root.supervised?.run('dev', new AbortController().signal);
    lifecycleMocks.container.runnerRegistry.get.mockResolvedValue({
      ...record('owner'),
      state: 'completed',
      exit: { reason: 'completed', code: 0, signal: null, finishedAt: '2026-08-07T00:00:05.000Z' },
    });
    await vi.waitFor(
      () =>
        expect(complete).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ type: 'po-runner-finished' }),
          `runner-finished:${JSON.stringify(['owner', 'runner-a'])}`,
        ),
      { timeout: 3000 },
    );
    expect(lifecycleMocks.container.bashRunService.run).toHaveBeenCalledOnce();
  });

  it('hands a code-mode command to the normal foreground race once', async () => {
    const { root } = await mountSession(arrangeHub(), 'owner');
    promoteFor('owner');
    const run = lifecycleMocks.container.bashRunService.run;
    await expect(root.supervised?.run('dev', new AbortController().signal)).resolves.toMatchObject({
      kind: 'promoted',
      id: 'runner-a',
    });
    expect(run).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledWith(expect.objectContaining({ command: 'dev', sessionId: 'owner' }));
  });

  it('forwards the trusted expectedBinding argument from supervised.run to bashRunService.run', async () => {
    const { root } = await mountSession(arrangeHub(), 'owner');
    promoteFor('owner');
    const run = lifecycleMocks.container.bashRunService.run;
    const expectedBinding = { profileId: 'env-a', generation: 2 };
    await expect(root.supervised?.run('dev', new AbortController().signal, expectedBinding)).resolves.toMatchObject({
      kind: 'promoted',
      id: 'runner-a',
    });
    expect(run).toHaveBeenCalledWith(expect.objectContaining({ command: 'dev', sessionId: 'owner', expectedBinding }));
  });

  it('attributes a workflow child routed launch to the trusted workflow owner session', async () => {
    const shared = arrangeHub();
    await mountSession(shared, 'owner');
    const child = await mountSession(shared, 'child', { workflowOwner: 'owner' });
    promoteFor('owner');

    await expect(child.routed.start(input)).resolves.toMatchObject({ id: 'runner-a', backend: 'native' });

    expect(lifecycleMocks.container.bashRunService.run).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ sessionId: 'owner', backend: 'native' }),
    );
    expect(lifecycleMocks.container.lifeline.arm).toHaveBeenCalledWith('owner');
    expect(lifecycleMocks.container.lifeline.arm).not.toHaveBeenCalledWith('child');
    expect(lifecycleMocks.container.runnerRegistry.get).toHaveBeenCalledWith('runner-a', 'owner');
    expect(shared.host().getOwner('owner')).toBeDefined();
    expect(shared.host().getOwner('child')).toBeDefined();
  });

  it('targets the session itself when there is no workflow context, whatever the environment claims', async () => {
    const shared = arrangeHub();
    await mountSession(shared, 'owner');
    const plain = await mountSession(shared, 'plain', {
      environment: { PO_OWNER_SESSION_ID: 'owner', PO_WORKFLOW_OWNER_SESSION_ID: 'owner' },
    });
    promoteFor('plain');

    await plain.routed.start(input);

    expect(lifecycleMocks.container.bashRunService.run).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ sessionId: 'plain' }),
    );
    expect(lifecycleMocks.container.lifeline.arm).toHaveBeenCalledWith('plain');
    expect(lifecycleMocks.container.lifeline.arm).not.toHaveBeenCalledWith('owner');
  });

  it('keeps top-level package launches on the session itself, even with a workflow context', async () => {
    const shared = arrangeHub();
    await mountSession(shared, 'owner');
    const child = await mountSession(shared, 'child', { workflowOwner: 'owner' });
    promoteFor('child');

    await child.launch.start(input);

    expect(lifecycleMocks.container.bashRunService.run).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ sessionId: 'child' }),
    );
  });

  it('refuses with owner unavailable when the owner is missing or lives in another build, spawning nothing', async () => {
    const shared = arrangeHub();
    const otherBuild = arrangeHub();
    await mountSession(otherBuild, 'owner');
    const child = await mountSession(shared, 'child', { workflowOwner: 'owner' });

    await expect(child.routed.start(input)).rejects.toThrow('owner unavailable');
    await expect(child.routed.list()).rejects.toThrow('owner unavailable');
    expect(() => child.routed.onChange(() => undefined)).toThrow('owner unavailable');
    expect(lifecycleMocks.container.bashRunService.run).not.toHaveBeenCalled();
    expect(lifecycleMocks.container.lifeline.arm).not.toHaveBeenCalled();
  });

  it('unregisters the owner before draining its launch and before runtime cleanup', async () => {
    const shared = arrangeHub();
    const owner = await mountSession(shared, 'owner');
    const child = await mountSession(shared, 'child', { workflowOwner: 'owner' });
    promoteFor('owner');
    let finish: () => void = () => undefined;
    lifecycleMocks.container.bashRunService.run.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = () => resolve({ kind: 'promoted', ...record('owner'), backend: 'native', reason: 'requested' });
      }),
    );
    const pending = child.routed.start(input);
    const cancelled = expect(pending).rejects.toThrow(/cancelled/u);
    await vi.waitFor(() => expect(lifecycleMocks.container.bashRunService.run).toHaveBeenCalledTimes(1));

    const stopping = owner.root.onStop();
    // Synchronously: no new routed call can reach an owner that is going away.
    expect(shared.host().getOwner('owner')).toBeUndefined();
    await expect(child.routed.start(input)).rejects.toThrow('owner unavailable');
    await Promise.resolve();
    // The launch drain is still waiting on the routed start, so the runtime has not been cleaned up.
    expect(lifecycleMocks.container.runnerRegistry.close).not.toHaveBeenCalled();
    finish();
    await cancelled;
    await stopping;
    expect(lifecycleMocks.container.runnerRegistry.close).toHaveBeenCalledOnce();
    expect(lifecycleMocks.container.lifeline.dispose).toHaveBeenCalledOnce();
  });

  it('continues runtime cleanup and stays unregistered when the launch drain throws', async () => {
    const shared = arrangeHub();
    const owner = await mountSession(shared, 'owner');
    promoteFor('owner');
    await owner.launch.start(input);
    lifecycleMocks.container.runnerRegistry.subscribe.mockReturnValueOnce(() => {
      throw new Error('unsubscribe failed');
    });
    owner.launch.onChange(() => undefined);

    await expect(owner.root.onStop()).rejects.toThrow('unsubscribe failed');

    expect(shared.host().getOwner('owner')).toBeUndefined();
    expect(lifecycleMocks.container.runnerRegistry.close).toHaveBeenCalledOnce();
    expect(lifecycleMocks.container.lifeline.dispose).toHaveBeenCalledOnce();
  });

  it('drains the launch and releases runners when the synchronous code-mode cleanup throws', async () => {
    const shared = arrangeHub();
    const failure = new Error('Code-mode cleanup failed');
    const stopCodemode = vi.fn().mockImplementationOnce(() => {
      throw failure;
    });
    const owner = await mountSession(shared, 'owner', { stopCodemode });
    promoteFor('owner');
    await owner.launch.start(input);

    await expect(owner.root.onStop()).rejects.toBe(failure);
    expect(shared.host().getOwner('owner')).toBeUndefined();
    expect(lifecycleMocks.container.runnerRegistry.close).toHaveBeenCalledOnce();
    expect(lifecycleMocks.container.lifeline.dispose).toHaveBeenCalledOnce();
  });
  it('fences a stopped predecessor from unregistering the replacement owner', async () => {
    const shared = arrangeHub();
    const predecessor = await mountSession(shared, 'owner');
    const replacement = await mountSession(shared, 'owner');
    const child = await mountSession(shared, 'child', { workflowOwner: 'owner' });
    promoteFor('owner');

    await predecessor.root.onStop();
    expect(shared.host().getOwner('owner')).toBeDefined();
    await expect(child.routed.start(input)).resolves.toMatchObject({ id: 'runner-a' });

    await replacement.root.onStop();
    expect(shared.host().getOwner('owner')).toBeUndefined();
  });

  it('keeps handed-off runners and the owner when a child session stops, and still stops them with the owner', async () => {
    const shared = arrangeHub();
    const owner = await mountSession(shared, 'owner');
    const child = await mountSession(shared, 'child', { workflowOwner: 'owner' });
    const owned = promoteFor('owner');
    await child.routed.start(input);

    await child.root.onStop();

    expect(shared.host().getOwner('child')).toBeUndefined();
    expect(shared.host().getOwner('owner')).toBeDefined();
    expect(lifecycleMocks.stopRunnerProcess).not.toHaveBeenCalled();
    await expect(owner.routed.list()).resolves.toHaveLength(0);

    await owner.root.onStop();
    expect(lifecycleMocks.stopRunnerProcess).toHaveBeenCalledWith(
      owned,
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ intent: expect.objectContaining({ terminationReason: 'parent_session_cleanup' }) }),
      expect.anything(),
    );
  });
});
