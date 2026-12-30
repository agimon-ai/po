import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  PoHeadlessHost,
  type PoHeadlessExecutionContext,
  type PoHeadlessHostService,
} from '@agimon-ai/po-core/headless';
import type { PoDirectEventBus } from '@agimon-ai/po-core/hubChannel';
import type { PoPlatform } from '@agimon-ai/po-core/platform';
import { PoServerScope, type PoServerHostService } from '@agimon-ai/po-core/serverPlugin';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { serverPlugin as runnerServerPlugin } from '../../../generated/server';
import { OBSERVE_SESSIONS_FLAG } from '../../../src/constants/lifeline';
import { PO_RUNNER_LAUNCH_CONTRACT, type PoRunnerLaunchService } from '../../../src/exports/launch';
import { RUNNER_SERVER_SCOPE_CONTRACT } from '../../../src/extensions/workspaces/sessions/(backend)/_lib/serverRoot';
import { NodeProcessControl } from '../../../src/services/processControl';
import { cleanupRunnerSession } from '../../../src/services/runnerHost';
import { RunnerPaths } from '../../../src/services/runnerPaths';
import type { RunnerHostPlatform } from '../../../src/services/runnerPlatform';
import type { ProcessRegistryPort } from '../../../src/services/runnerRegistry';
import { createRunnerHostTeardown } from '../../../src/services/runnerTeardown';
import { createTestRunnerPlatform } from '../../helpers/platform';

function makeHostGrantExpired(): Error {
  return Object.assign(new Error('Service access expired.'), { _tag: 'HostGrantExpired' });
}

function makeFakeObserverChild() {
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
  const emit = (event: string, ...args: unknown[]) => {
    for (const listener of Array.from(listeners.get(event) ?? [])) listener(...args);
  };
  const sent: unknown[] = [];
  let connected = true;
  const disconnect = vi.fn(() => {
    connected = false;
    queueMicrotask(() => emit('exit', 0, null));
  });
  const child = {
    pid: 999_991,
    get connected() {
      return connected;
    },
    killed: false,
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    stdin: null,
    stdout: null,
    stderr: null,
    kill: vi.fn(() => {
      connected = false;
      queueMicrotask(() => emit('exit', null, 'SIGKILL'));
      return true;
    }),
    unref: vi.fn(),
    unrefChannel: vi.fn(),
    disconnect,
    send: vi.fn((message: unknown, callback?: (error: Error | null) => void) => {
      sent.push(message);
      callback?.(null);
      if (typeof message === 'object' && message !== null && 'generation' in message) {
        const generation = (message as { generation?: unknown }).generation;
        if (typeof generation === 'string') {
          queueMicrotask(() => emit('message', { generation, ok: true }));
        }
      }
      return true;
    }),
    on: vi.fn((event: string, listener: (...args: unknown[]) => void) => {
      const set = listeners.get(event) ?? new Set();
      set.add(listener);
      listeners.set(event, set);
      if (event === 'message') queueMicrotask(() => emit('message', 'ready'));
      return child;
    }),
    once: vi.fn((event: string, listener: (...args: unknown[]) => void) => {
      const wrapped = (...args: unknown[]) => {
        listeners.get(event)?.delete(wrapped);
        listener(...args);
      };
      const set = listeners.get(event) ?? new Set();
      set.add(wrapped);
      listeners.set(event, set);
      return child;
    }),
    off: vi.fn((event: string, listener: (...args: unknown[]) => void) => {
      listeners.get(event)?.delete(listener);
      return child;
    }),
  };
  return { child, sent, disconnect };
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as { code?: string }).code !== 'ESRCH';
  }
}

describe('runner host-owned teardown after session grant expiry', () => {
  const scopes: PoServerScope[] = [];
  const tempDirs: string[] = [];
  const spawnedPids: number[] = [];

  beforeEach(() => {
    scopes.length = 0;
    tempDirs.length = 0;
    spawnedPids.length = 0;
  });

  afterEach(async () => {
    for (const scope of scopes.splice(0).reverse()) {
      await scope.dispose().catch(() => undefined);
    }
    for (const pid of spawnedPids.splice(0)) {
      try {
        process.kill(process.platform === 'win32' ? pid : -pid, 'SIGKILL');
      } catch {
        // Already exited.
      }
    }
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('stops active owned processes and removes the owned generation directory after session grants expire, while session grants remain expired', async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'po-runner-teardown-'));
    tempDirs.push(tempRoot);
    const sessionTemp = path.join(tempRoot, 'session-temp');
    const repoDir = path.join(tempRoot, 'repo');
    fs.mkdirSync(sessionTemp, { recursive: true, mode: 0o700 });
    fs.mkdirSync(repoDir, { recursive: true });

    const observer = makeFakeObserverChild();
    const node = createNodePlatform();
    const realSpawnExtended = node.hostRuntime.spawnExtendedProcess!;
    const spawnExtendedProcess = vi.fn((...args: Parameters<typeof realSpawnExtended>) => {
      const [, argv] = args;
      if (argv.includes(OBSERVE_SESSIONS_FLAG)) {
        return observer.child as unknown as ReturnType<typeof realSpawnExtended>;
      }
      return realSpawnExtended(...args);
    });
    const platform: PoPlatform = {
      ...node,
      env: () => node.env(sessionTemp),
      hostRuntime: { ...node.hostRuntime, spawnExtendedProcess },
    };

    const environment: Record<string, string> = {
      ...process.env,
      PO_SESSION_TEMP_DIR: sessionTemp,
    } as Record<string, string>;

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
        cwd: repoDir,
        environment: { ...environment, ...(sessionId ? { SESSION_ID: sessionId } : {}) },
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

    const sessionScope = await PoServerScope.open('session', workspaceScope);
    const execution = {
      cwd: repoDir,
      sessionId: 'session-a',
      selection: { preset: 'copilot', activeLayers: ['runner'], domains: [], modes: [] },
      toolContinuation: {
        admit: async ({ args }: { args: Record<string, unknown> }) => args,
        finalize: async ({ result }: { result: unknown }) => result,
      },
      client: { notify: vi.fn(), request: vi.fn(async () => undefined), setStatus: vi.fn() },
      session: {
        entries: () => [],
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
    const headless = {
      context: execution,
      select: vi.fn(async () => undefined),
      registerTool: vi.fn(() => ({ dispose: vi.fn() })),
      registerCommand: vi.fn(() => ({ dispose: vi.fn() })),
      registerHook: vi.fn(() => ({ dispose: vi.fn() })),
      registerResource: vi.fn(() => ({ dispose: vi.fn() })),
      registerActivity: vi.fn(() => ({ dispose: vi.fn() })),
    } as unknown as PoHeadlessHostService;

    await sessionScope.bind(PoHeadlessHost, headless);
    await sessionScope.serve({ host: makeHost('session', 'session-a'), platform });
    await sessionScope.install([runnerServerPlugin], installOptions);
    expect(failures).toEqual([]);

    const runnerScope = sessionScope.resolve(RUNNER_SERVER_SCOPE_CONTRACT);
    expect(runnerScope?.platform).toBeDefined();
    const sessionPlatform = runnerScope!.platform!;
    const launch = sessionScope.resolve<PoRunnerLaunchService>(PO_RUNNER_LAUNCH_CONTRACT);
    expect(launch).toBeDefined();

    const started = await launch!.start({
      name: 'sleeper',
      command: [`"${process.execPath}" -e "setTimeout(() => {}, 30000)"`],
      cwd: repoDir,
    });
    spawnedPids.push(started.pid);
    expect(isPidAlive(started.pid)).toBe(true);

    const sessionDir = path.join(sessionTemp, 'po-runner', 'session-a');
    const ownerFile = path.join(sessionDir, 'runs', '.owner');
    expect(fs.existsSync(ownerFile)).toBe(true);
    const generation = fs.readFileSync(ownerFile, 'utf8');
    expect(generation.length).toBeGreaterThan(0);

    // Disposing the session revokes session host grants BEFORE running session finalizers.
    // Teardown must stop the active runner process and remove the owned generation directory
    // using private host-owned cleanup, without disposal errors.
    await sessionScope.dispose();

    expect(notices.filter((message) => message.includes('did not dispose'))).toEqual([]);
    expect(isPidAlive(started.pid)).toBe(false);
    expect(fs.existsSync(sessionDir)).toBe(false);
    expect(observer.sent).toContainEqual({ forget: generation });
    expect(observer.disconnect).toHaveBeenCalledOnce();

    // Session operations remain on the revocable session platform and still fail after expiry.
    const sessionProcessControl = new NodeProcessControl(sessionPlatform);
    expect(() => sessionProcessControl.isAlive(started.pid)).toThrow('Service access expired.');
    expect(() => sessionProcessControl.signalGroup(started.pid, 'SIGTERM')).toThrow('Service access expired.');
    expect(() =>
      sessionPlatform.hostRuntime.localFiles!.detachOwnedDirectorySync!(
        path.join(sessionTemp, 'po-runner'),
        sessionDir,
        ownerFile,
        generation,
      ),
    ).toThrow('Service access expired.');

    await hostScope.dispose();
    expect(notices.filter((message) => message.includes('did not dispose'))).toEqual([]);
  });

  it('enforces least-authority boundaries on owned PIDs, session identity, generation marker, and host grant expiry', async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'po-runner-teardown-fence-'));
    tempDirs.push(tempRoot);
    const sessionTemp = path.join(tempRoot, 'session-temp');
    fs.mkdirSync(sessionTemp, { recursive: true, mode: 0o700 });

    const base = createTestRunnerPlatform();
    let hostGrantActive = true;
    const hostKill = vi.fn((...args: Parameters<NonNullable<RunnerHostPlatform['hostProcess']['kill']>>) => {
      if (!hostGrantActive) throw makeHostGrantExpired();
      return base.hostProcess.kill!(...args);
    });
    const hostDetach = vi.fn((storeDir: string, directory: string, ownerFile: string, generation?: string) => {
      if (!hostGrantActive) throw makeHostGrantExpired();
      return base.hostRuntime.localFiles!.detachOwnedDirectorySync!(storeDir, directory, ownerFile, generation);
    });
    const hostPlatform: Omit<RunnerHostPlatform, 'fs'> = {
      path: base.path,
      hostProcess: { ...base.hostProcess, kill: hostKill },
      hostRuntime: {
        ...base.hostRuntime,
        localFiles: {
          ...base.hostRuntime.localFiles!,
          detachOwnedDirectorySync: hostDetach,
        },
      },
      ...(base.hostTerminal ? { hostTerminal: base.hostTerminal } : {}),
    };

    const teardown = createRunnerHostTeardown({
      hostPlatform,
      fs: base.fs,
      environment: { PO_SESSION_TEMP_DIR: sessionTemp },
      expectedSessionId: 'session-owned',
    });

    // Owned PIDs are defensively copied; unowned PIDs are refused without touching hostProcess.
    const owned = new Set([process.pid]);
    const control = teardown.createOwnedProcessControl(owned);
    owned.add(999_999);
    expect(control.isAlive(process.pid)).toBe(true);
    expect(() => control.isAlive(999_999)).toThrow('cannot probe unowned pid 999999');
    expect(() => control.signalGroup(999_999, 'SIGTERM')).toThrow('cannot signal unowned pid 999999');
    expect(hostKill).toHaveBeenCalledTimes(1);

    // Unowned session or invalid/mismatched generation is refused or left intact.
    const ownedDir = path.join(sessionTemp, 'po-runner', 'session-owned');
    const runsDir = path.join(ownedDir, 'runs');
    fs.mkdirSync(runsDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(runsDir, '.owner'), 'gen-current');

    await expect(teardown.removeOwnedGenerationDirectory('other-session', 'gen-current')).rejects.toThrow(
      'cannot remove unowned session other-session',
    );
    await expect(teardown.removeOwnedGenerationDirectory('session-owned', '')).rejects.toThrow(
      'Invalid runner cleanup generation',
    );
    await expect(teardown.removeOwnedGenerationDirectory('../escape', 'gen-current')).rejects.toThrow(
      'Invalid runner session identity',
    );
    await teardown.removeOwnedGenerationDirectory('session-owned', 'gen-stale');
    expect(fs.existsSync(ownedDir)).toBe(true);

    // Once the host grant itself expires, teardown propagates HostGrantExpired with no bypass.
    hostGrantActive = false;
    expect(() => control.isAlive(process.pid)).toThrow('Service access expired.');
    await expect(teardown.removeOwnedGenerationDirectory('session-owned', 'gen-current')).rejects.toThrow(
      'Service access expired.',
    );
    expect(fs.existsSync(ownedDir)).toBe(true);
  });

  it('allows cleanupRunnerSession to release owned records and remove the owned generation directory when the session platform is expired', async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'po-runner-cleanup-expired-'));
    tempDirs.push(tempRoot);
    const sessionTemp = path.join(tempRoot, 'session-temp');
    const repoDir = path.join(tempRoot, 'repo');
    fs.mkdirSync(sessionTemp, { recursive: true, mode: 0o700 });
    fs.mkdirSync(repoDir, { recursive: true });

    const base = createTestRunnerPlatform();
    const expiredSessionPlatform: RunnerHostPlatform = {
      ...base,
      hostProcess: {
        ...base.hostProcess,
        kill: () => {
          throw makeHostGrantExpired();
        },
        isProcessAlive: () => {
          throw makeHostGrantExpired();
        },
      },
      hostRuntime: {
        ...base.hostRuntime,
        localFiles: {
          ...base.hostRuntime.localFiles!,
          detachOwnedDirectorySync: () => {
            throw makeHostGrantExpired();
          },
        },
      },
    };

    const environment = { PO_SESSION_TEMP_DIR: sessionTemp };
    const paths = new RunnerPaths(repoDir, environment, expiredSessionPlatform);
    await paths.ensureDirectories('session-exp');
    const ownerFile = path.join(paths.stateDirectory('session-exp'), '.owner');
    fs.writeFileSync(ownerFile, 'gen-1');
    const repoPath = await paths.repositoryPath();

    const releaseProcess = vi.fn(async () => true);
    const processRegistry: ProcessRegistryPort = {
      registerProcess: vi.fn(),
      releaseProcess,
      processStatus: async () => false,
      listProcesses: vi.fn(async () => [
        {
          resourceKey: 'po-runner:run-1',
          generation: 1,
          serviceName: 'po-runner-run-1',
          serviceType: 'runner',
          environment: 'session-exp',
          pid: 999_998,
          launchId: 'launch-1',
          leaseId: 'lease-1',
          metadata: { repositoryPath: repoPath, sessionId: 'session-exp', hostPid: base.hostProcess.pid },
        },
      ]),
      close: vi.fn(),
    } as unknown as ProcessRegistryPort;

    const teardown = createRunnerHostTeardown({
      hostPlatform: base,
      fs: base.fs,
      environment,
      expectedSessionId: 'session-exp',
    });

    await cleanupRunnerSession({
      sessionId: 'session-exp',
      paths,
      processRegistry,
      ownerPid: base.hostProcess.pid,
      generation: 'gen-1',
      processControl: new NodeProcessControl(expiredSessionPlatform),
      platform: expiredSessionPlatform,
      teardown,
    });

    expect(releaseProcess).toHaveBeenCalledOnce();
    expect(fs.existsSync(path.join(sessionTemp, 'po-runner', 'session-exp'))).toBe(false);
    // Calling removeSessionFiles directly on the session-scoped RunnerPaths still expires.
    await expect(paths.removeSessionFiles('session-exp', 'gen-1')).rejects.toThrow('Service access expired.');
  });

  it('never recursively removes the shared store directory when a concurrent sibling appears during teardown', async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'po-runner-teardown-sibling-'));
    tempDirs.push(tempRoot);
    const sessionTemp = path.join(tempRoot, 'session-temp');
    const storeDir = path.join(sessionTemp, 'po-runner');
    const ownedDir = path.join(storeDir, 'session-a');
    fs.mkdirSync(path.join(ownedDir, 'runs'), { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(ownedDir, 'runs', '.owner'), 'gen-1');

    const base = createTestRunnerPlatform();
    const siblingOwner = path.join(storeDir, 'session-b', 'runs', '.owner');
    const removedTargets: string[] = [];
    const trackedFs = {
      ...base.fs,
      remove: async (
        target: string,
        options: { recursive?: boolean; force?: boolean } | undefined,
        context: Parameters<typeof base.fs.remove>[2],
      ) => {
        removedTargets.push(target);
        const result = await base.fs.remove(target, options, context);
        if (target.includes('.removing-gen-1')) {
          fs.mkdirSync(path.dirname(siblingOwner), { recursive: true, mode: 0o700 });
          fs.writeFileSync(siblingOwner, 'sibling-gen');
        }
        return result;
      },
    };

    const teardown = createRunnerHostTeardown({
      hostPlatform: base,
      fs: trackedFs,
      environment: { PO_SESSION_TEMP_DIR: sessionTemp },
      expectedSessionId: 'session-a',
    });

    await teardown.removeOwnedGenerationDirectory('session-a', 'gen-1');

    expect(fs.existsSync(ownedDir)).toBe(false);
    expect(fs.readFileSync(siblingOwner, 'utf8')).toBe('sibling-gen');
    expect(removedTargets).not.toContain(storeDir);
  });

  it('atomically removes an empty shared store directory when supported and leaves it intact otherwise', async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'po-runner-teardown-empty-'));
    tempDirs.push(tempRoot);
    const sessionTemp = path.join(tempRoot, 'session-temp');
    const storeDir = path.join(sessionTemp, 'po-runner');
    const ownedDir = path.join(storeDir, 'session-a');
    fs.mkdirSync(path.join(ownedDir, 'runs'), { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(ownedDir, 'runs', '.owner'), 'gen-1');

    const base = createTestRunnerPlatform();
    const teardownSupported = createRunnerHostTeardown({
      hostPlatform: base,
      fs: base.fs,
      environment: { PO_SESSION_TEMP_DIR: sessionTemp },
      expectedSessionId: 'session-a',
    });

    await teardownSupported.removeOwnedGenerationDirectory('session-a', 'gen-1');
    expect(fs.existsSync(storeDir)).toBe(false);

    fs.mkdirSync(path.join(ownedDir, 'runs'), { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(ownedDir, 'runs', '.owner'), 'gen-2');
    const removedTargets: string[] = [];
    const unsupportedHostPlatform: Omit<RunnerHostPlatform, 'fs'> = {
      path: base.path,
      hostProcess: base.hostProcess,
      hostRuntime: { ...base.hostRuntime, artifactFiles: undefined },
      ...(base.hostTerminal ? { hostTerminal: base.hostTerminal } : {}),
    };
    const unsupportedFs = {
      ...base.fs,
      artifactFiles: undefined,
      remove: async (
        target: string,
        options: { recursive?: boolean; force?: boolean } | undefined,
        context: Parameters<typeof base.fs.remove>[2],
      ) => {
        removedTargets.push(target);
        return base.fs.remove(target, options, context);
      },
    };
    const teardownUnsupported = createRunnerHostTeardown({
      hostPlatform: unsupportedHostPlatform,
      fs: unsupportedFs,
      environment: { PO_SESSION_TEMP_DIR: sessionTemp },
      expectedSessionId: 'session-a',
    });

    await teardownUnsupported.removeOwnedGenerationDirectory('session-a', 'gen-2');
    expect(fs.existsSync(ownedDir)).toBe(false);
    expect(fs.existsSync(storeDir)).toBe(true);
    expect(removedTargets).not.toContain(storeDir);
  });
});
