import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { SUBAGENT_ROOT_SESSION_ENV } from '@agimon-ai/po-session/childProcess';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { IRunnerPaths } from '../../src/services/runnerPaths/type';
import type { RunnerHostPlatform } from '../../src/services/runnerPlatform';
import { RunnerRegistry } from '../../src/services/runnerRegistry';
import type { ProcessRegistryPort } from '../../src/services/runnerRegistry';
import type { IProcessControl } from '../../src/types/processControl';
import { runnerEffectsForTest } from '../doubles';
import { createTestRunnerPlatform } from '../helpers/platform';
const RETAINED_HISTORY_RECORDS = 500;

let directory: string;
const EMPTY_ENVIRONMENT = Object.freeze({});
const open: RunnerRegistry[] = [];

function pathsFor(repositoryPath: string, stateDirectory = path.join(directory, 'runs')): IRunnerPaths {
  return {
    repositoryPath: async () => repositoryPath,
    setSessionId: () => undefined,
    logDirectory: () => path.join(repositoryPath, 'logs'),
    logPathFor: (name) => path.join(repositoryPath, 'logs', `${name}.log`),
    rotatedLogPathFor: (name) => path.join(repositoryPath, 'logs', `${name}.log.1`),
    rawLogPathFor: (name) => path.join(repositoryPath, 'logs', `${name}.log.raw`),
    stateDirectory: () => stateDirectory,
    statePathFor: (id) => path.join(stateDirectory, `${id}.json`),
    ensureDirectories: async () => {
      fs.mkdirSync(stateDirectory, { recursive: true });
    },
    sweepHistory: async () => ({ removed: [], errors: [] }),
    storeDirectory: () => directory,
  };
}

function controlWith(alive: ReadonlySet<number>): IProcessControl {
  return { isAlive: (pid) => alive.has(pid), signalGroup: () => true };
}

function registryFor(
  repositoryPath: string,
  alive: ReadonlySet<number> = new Set([1, 2, 3]),
  port: ProcessRegistryPort = portFor(alive),
  environment: Readonly<Record<string, string | undefined>> = EMPTY_ENVIRONMENT,
  stateDirectory?: string,
  platform?: RunnerHostPlatform,
): RunnerRegistry {
  const registry = new RunnerRegistry(
    runnerEffectsForTest(),
    pathsFor(repositoryPath, stateDirectory),
    controlWith(alive),
    port,
    environment,
    undefined,
    platform,
  );
  open.push(registry);
  return registry;
}

type Lease = Awaited<ReturnType<ProcessRegistryPort['registerProcess']>>;
const leases = new Map<string, Lease>();
function portFor(alive: ReadonlySet<number> = new Set()): ProcessRegistryPort {
  return {
    registerProcess: async (input) => {
      expect(input.durable).toBe(true);
      const lease = {
        ...input,
        leaseId: crypto.randomUUID(),
        generation: 1,
        processStartId: 'start',
        pgid: null,
        isGroupLeader: false,
        commandSummary: input.commandSummary ?? '',
      };
      leases.set(lease.leaseId, lease);
      return lease;
    },
    listProcesses: async () => [...leases.values()],
    releaseProcess: async ({ leaseId, generation }) =>
      leases.get(leaseId)?.generation === generation && leases.delete(leaseId),
    signalProcess: async () => false,
    processStatus: async ({ leaseId }) => alive.has(leases.get(leaseId)?.pid ?? -1),
  };
}

function inputFor(name: string, pid: number, sessionId = 'session-a') {
  return {
    id: name,
    name,
    pid,
    command: `sleep ${pid}`,
    cwd: '/tmp',
    logPath: `/tmp/${name}.log`,
    interactive: false,
    sessionId,
    backend: 'native' as const,
  };
}

beforeEach(() => {
  leases.clear();
  vi.clearAllMocks();
  directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'po-runner-registry-')));
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const registry of open.splice(0)) registry.close();
  fs.rmSync(directory, { recursive: true, force: true });
});

describe('RunnerRegistry', () => {
  it('round-trips a runner through the shared registry', async () => {
    const registry = registryFor('/repo/main');
    const registered = await registry.register(inputFor('api', 1));

    expect(registered.name).toBe('api');
    expect(registered.hostPid).toBe(process.pid);

    const found = await registry.get('api');
    expect(found).toMatchObject({
      name: 'api',
      pid: 1,
      command: 'sleep 1',
      cwd: '/tmp',
      logPath: '/tmp/api.log',
      interactive: false,
      sessionId: 'session-a',
    });
  });

  it('records each finished runner once, with how it ended', async () => {
    const telemetry = { recordEvent: vi.fn(async () => {}) };
    const registry = new RunnerRegistry(
      runnerEffectsForTest(),
      pathsFor('/repo/main'),
      controlWith(new Set([1])),
      portFor(),
      EMPTY_ENVIRONMENT,
      telemetry,
    );
    open.push(registry);
    await registry.register(inputFor('build', 1));
    await registry.complete('build', { reason: 'failed', code: 2, signal: null });
    await registry.complete('build', { reason: 'failed', code: 2, signal: null });

    expect(telemetry.recordEvent).toHaveBeenCalledTimes(1);
    expect(telemetry.recordEvent).toHaveBeenCalledWith(
      'po_runner.process_finished',
      expect.objectContaining({ outcome: 'failed', 'runner.exit_code': 2, 'runner.backend': 'native' }),
    );
  });
  it('preserves trusted termination evidence when completion observes only process state', async () => {
    const owner = registryFor('/repo/main');
    const observer = registryFor('/repo/main');
    await owner.register(inputFor('timeout', 1));
    await owner.requestTermination('timeout', { reason: 'timed_out', terminationReason: 'timeout' });
    await observer.requestTermination('timeout', {
      reason: 'stopped',
      terminationReason: 'parent_session_cleanup',
    });
    await observer.complete('timeout', { reason: 'signaled', code: null, signal: 'SIGTERM' });
    expect((await owner.get('timeout'))?.exit).toMatchObject({
      reason: 'timed_out',
      signal: 'SIGTERM',
      terminationReason: 'timeout',
    });

    await owner.register(inputFor('stopped', 2));
    await owner.requestTermination('stopped', {
      reason: 'stopped',
      terminationReason: 'user_stop',
      stopReason: 'user requested',
    });
    await observer.complete('stopped', { reason: 'backend_lost', code: null, signal: null });
    expect((await owner.get('stopped'))?.exit).toMatchObject({
      reason: 'stopped',
      terminationReason: 'user_stop',
      stopReason: 'user requested',
    });

    await owner.register(inputFor('owner-lost', 3));
    await observer.complete('owner-lost', {
      reason: 'stopped',
      code: null,
      signal: 'SIGTERM',
      terminationReason: 'owner_lost',
    });
    expect((await owner.get('owner-lost'))?.exit).toMatchObject({ terminationReason: 'owner_lost' });
  });
  it('reads only the requested primary metadata record with retained history', async () => {
    const platform = createTestRunnerPlatform();
    const registry = registryFor('/repo/main', undefined, undefined, undefined, undefined, platform);
    await registry.register(inputFor('api', 1));
    for (let index = 0; index < RETAINED_HISTORY_RECORDS; index += 1) {
      fs.writeFileSync(path.join(directory, 'runs', `unrelated-${index}.json`), '{ invalid json', 'utf8');
    }
    const readFile = vi.spyOn(platform.fs, 'readTextFile');
    const emitWarning = vi.spyOn(process, 'emitWarning');

    await expect(registry.get('api')).resolves.toMatchObject({ id: 'api' });

    const metadataReads = readFile.mock.calls
      .map(([target]) => (typeof target === 'string' ? target : ''))
      .filter((target) => target.endsWith('.json'));
    expect(metadataReads).toEqual([path.join(directory, 'runs', 'api.json')]);
    expect(emitWarning).not.toHaveBeenCalled();
  });

  it('ignores command and exit sidecars when listing history', async () => {
    const registry = registryFor('/repo/main');
    await registry.register(inputFor('api', 1));
    fs.writeFileSync(path.join(directory, 'runs', 'api.command.json'), '{ invalid json', 'utf8');
    fs.writeFileSync(path.join(directory, 'runs', 'api.exit.json'), '{ invalid json', 'utf8');
    const emitWarning = vi.spyOn(process, 'emitWarning');

    await expect(registry.listAll()).resolves.toMatchObject([{ id: 'api' }]);
    expect(emitWarning).not.toHaveBeenCalled();
  });

  it('skips metadata removed between listing and reading', async () => {
    const platform = createTestRunnerPlatform();
    const registry = registryFor('/repo/main', undefined, undefined, undefined, undefined, platform);
    await registry.register(inputFor('api', 1));
    const emitWarning = vi.spyOn(process, 'emitWarning').mockImplementation(() => undefined);
    const read = platform.fs.readTextFile.bind(platform.fs);
    vi.spyOn(platform.fs, 'readTextFile').mockImplementationOnce((target, context) => {
      fs.unlinkSync(path.join(directory, 'runs', 'api.json'));
      return read(target, context);
    });
    await expect(registry.listAll()).resolves.toEqual([]);
    expect(emitWarning).not.toHaveBeenCalled();
  });

  it('returns undefined for missing or malformed primary metadata', async () => {
    const registry = registryFor('/repo/main');
    const emitWarning = vi.spyOn(process, 'emitWarning').mockImplementation(() => undefined);

    await expect(registry.get('missing')).resolves.toBeUndefined();
    expect(emitWarning).not.toHaveBeenCalled();

    fs.mkdirSync(path.join(directory, 'runs'), { recursive: true });
    fs.writeFileSync(path.join(directory, 'runs', 'malformed.json'), '{ invalid json', 'utf8');
    await expect(registry.get('malformed')).resolves.toBeUndefined();

    const registered = await registry.register(inputFor('api', 1));
    fs.writeFileSync(
      path.join(directory, 'runs', 'mismatched.json'),
      JSON.stringify({ ...registered, id: 'different-id' }),
      'utf8',
    );
    await expect(registry.get('mismatched')).resolves.toBeUndefined();
    expect(emitWarning).toHaveBeenCalledTimes(2);
  });

  it('warns about malformed primary records while listing valid history', async () => {
    const registry = registryFor('/repo/main');
    await registry.register(inputFor('api', 1));
    fs.writeFileSync(path.join(directory, 'runs', 'broken.json'), '{ invalid json', 'utf8');
    const emitWarning = vi.spyOn(process, 'emitWarning').mockImplementation(() => undefined);

    await expect(registry.listAll()).resolves.toMatchObject([{ id: 'api' }]);
    expect(emitWarning).toHaveBeenCalledOnce();
  });

  it.each([true, false])('persists pending wakes across exit, fast exit: %s', async (fastExit) => {
    const registry = registryFor('/repo/main');
    await registry.register(inputFor('api', 1));
    if (!fastExit) await registry.markPromoted('api', true);
    await registry.complete('api', { reason: 'completed', code: 0, signal: null }, 'session-a');
    if (fastExit) await registry.markPromoted('api', true);
    expect(await registry.get('api')).toMatchObject({ state: 'completed', wakePending: true });
    await registry.acknowledgeWake('api', 'session-a');
    expect(await registry.get('api')).toMatchObject({ state: 'completed', wakePending: false });
  });

  it('notifies subscribers when runners are registered, promoted, and completed', async () => {
    const registry = registryFor('/repo/main');
    let changes = 0;
    const unsubscribe = registry.subscribe(() => {
      changes += 1;
    }, 'session-a');

    await registry.register(inputFor('api', 1));
    await registry.markPromoted('api');
    await registry.complete('api', { reason: 'completed', code: 0, signal: null }, 'session-a');
    unsubscribe();
    await registry.register(inputFor('web', 2));

    expect(changes).toBe(3);
  });

  it('notifies another registry instance for the same session and durable store', async () => {
    const publisherRegistry = registryFor('/repo/main');
    const toolRegistry = registryFor('/repo/main');
    const changed = vi.fn();
    const unsubscribe = publisherRegistry.subscribe(changed, 'session-a');

    await toolRegistry.register(inputFor('api', 1));

    expect(changed).toHaveBeenCalledOnce();
    expect(await publisherRegistry.listAll('session-a')).toMatchObject([{ id: 'api', state: 'running' }]);
    unsubscribe();
  });

  it('does not notify another session sharing the durable directory', async () => {
    const publisherRegistry = registryFor('/repo/main');
    const toolRegistry = registryFor('/repo/main');
    const changed = vi.fn();
    publisherRegistry.subscribe(changed, 'session-b');

    await toolRegistry.register(inputFor('api', 1, 'session-a'));

    expect(changed).not.toHaveBeenCalled();
  });

  it('does not notify the same session in a different durable store', async () => {
    const publisherRegistry = registryFor(
      '/repo/main',
      new Set([1, 2, 3]),
      portFor(),
      EMPTY_ENVIRONMENT,
      path.join(directory, 'other-runs'),
    );
    const toolRegistry = registryFor('/repo/main');
    const changed = vi.fn();
    publisherRegistry.subscribe(changed, 'session-a');

    await toolRegistry.register(inputFor('api', 1));

    expect(changed).not.toHaveBeenCalled();
  });

  it('isolates listener failures and preserves other subscribers', async () => {
    const platform = createTestRunnerPlatform();
    const registry = registryFor('/repo/main', undefined, undefined, undefined, undefined, platform);
    const changed = vi.fn();
    const emitWarning = vi.spyOn(platform.hostTerminal!, 'emitWarning').mockImplementation(() => undefined);
    registry.subscribe(() => {
      throw new Error('listener failed');
    }, 'session-a');
    registry.subscribe(changed, 'session-a');

    await expect(registry.register(inputFor('api', 1))).resolves.toMatchObject({ id: 'api' });

    expect(changed).toHaveBeenCalledOnce();
    expect(emitWarning).toHaveBeenCalledWith('Runner registry listener failed: Error: listener failed');
  });

  it('never returns a runner belonging to a sibling worktree', async () => {
    await registryFor('/repo/main').register(inputFor('api', 1));
    const sibling = registryFor('/repo/feature');
    await sibling.register(inputFor('api', 2));

    expect((await sibling.list()).map((record) => record.pid)).toEqual([2]);
    expect((await registryFor('/repo/main').list()).map((record) => record.pid)).toEqual([1]);
  });

  it('filters by the session that started the runner', async () => {
    const registry = registryFor('/repo/main');
    await registry.register(inputFor('api', 1, 'session-a'));
    await registry.register(inputFor('web', 2, 'session-b'));

    expect((await registry.listBySession('session-b')).map((record) => record.name)).toEqual(['web']);
  });

  it('lists descendant-owned runners by their inherited root without changing ownership', async () => {
    const environment = Object.freeze({ [SUBAGENT_ROOT_SESSION_ENV]: 'root-session' });
    const registry = registryFor('/repo/main', new Set([1, 2, 3]), portFor(), environment);
    const otherRegistry = registryFor('/repo/main');
    await registry.register(inputFor('child-api', 1, 'child-session'));
    await otherRegistry.register(inputFor('other-api', 2, 'other-root'));

    expect((await registry.listByRootSession('root-session')).map((record) => record.name)).toEqual(['child-api']);
    expect((await registry.listBySession('root-session')).map((record) => record.name)).toEqual([]);
    expect((await registry.listBySession('child-session')).map((record) => record.name)).toEqual(['child-api']);
  });

  it('releases an entry without touching the rest', async () => {
    const registry = registryFor('/repo/main');
    await registry.register(inputFor('api', 1));
    await registry.register(inputFor('web', 2));

    await registry.release('api');

    expect((await registry.list()).map((record) => record.name)).toEqual(['web']);
  });

  it('treats releasing an unknown runner as a no-op', async () => {
    await expect(registryFor('/repo/main').release('absent')).resolves.toBeUndefined();
  });

  it('surfaces a registration failure', async () => {
    const port = portFor();
    port.registerProcess = async () => {
      throw new Error('disk is full');
    };
    const registry = registryFor('/repo/main', new Set(), port);
    await expect(registry.register(inputFor('api', 1))).rejects.toThrow('disk is full');
  });

  it('does not retry denied supervisor signals by PID', async () => {
    const port = portFor(new Set([1]));
    const signal = vi.spyOn(port, 'signalProcess');
    const registry = registryFor('/repo/main', new Set(), port);
    const record = await registry.register(inputFor('api', 1));
    expect(await registry.stopLeasedProcess(record)).toBe(false);
    expect(signal).toHaveBeenCalledExactlyOnceWith(record.processLease, 'SIGTERM');
  });

  it('never releases a successor when a delayed completion holds the previous generation', async () => {
    const registry = registryFor('/repo/main');
    const record = await registry.register(inputFor('api', 1));
    const lease = leases.get(record.processLease!.leaseId)!;
    leases.set(lease.leaseId, { ...lease, generation: 2, pid: 2 });
    await registry.complete('api', { reason: 'completed', code: 0, signal: null }, 'session-a');
    expect(await registry.list()).toMatchObject([{ pid: 2, processLease: { generation: 2 } }]);
  });

  it('surfaces a release failure', async () => {
    const port = portFor();
    port.releaseProcess = async () => {
      throw new Error('registry is locked');
    };
    const registry = registryFor('/repo/main', new Set(), port);
    await registry.register(inputFor('api', 1));
    await expect(registry.release('api')).rejects.toThrow('registry is locked');
  });

  it('prunes entries whose process is gone', async () => {
    const registry = registryFor('/repo/main', new Set([2]));
    await registry.register(inputFor('api', 1));
    await registry.register(inputFor('web', 2));

    expect(await registry.pruneDead()).toEqual(['api']);
    expect((await registry.list()).map((record) => record.name)).toEqual(['web']);
  });

  it('recovers active registry metadata for the requested owning session', async () => {
    const registry = registryFor('/repo/main');
    await registry.register(inputFor('api', 1));
    fs.rmSync(path.join(directory, 'runs', 'api.json'));

    const completed = await registry.complete('api', { reason: 'completed', code: 0, signal: null }, 'session-a');

    expect(completed?.sessionId).toBe('session-a');
    expect((await registry.get('api', 'session-a'))?.state).toBe('completed');
  });

  it('does not complete an active runner from another session', async () => {
    const registry = registryFor('/repo/main');
    await registry.register(inputFor('api', 1));
    fs.rmSync(path.join(directory, 'runs', 'api.json'));

    await expect(
      registry.complete('api', { reason: 'completed', code: 0, signal: null }, 'session-b'),
    ).resolves.toBeUndefined();
    expect((await registry.list()).map((record) => record.id)).toEqual(['api']);
  });

  it('serializes promotion, stop intent and concurrent completion without reviving the record', async () => {
    const registry = registryFor('/repo/main');
    await registry.register(inputFor('api', 1));
    await Promise.all([
      registry.markPromoted('api'),
      registry.requestTermination('api', { reason: 'stopped', terminationReason: 'user_stop' }, 'session-a'),
      registry.complete('api', { reason: 'signaled', code: null, signal: 'SIGTERM' }, 'session-a'),
      registry.complete('api', { reason: 'failed', code: 5, signal: null }, 'session-a'),
      registry.markPromoted('api'),
    ]);
    expect(await registry.get('api', 'session-a')).toMatchObject({
      state: 'completed',
      promoted: true,
      exit: { reason: 'stopped', terminationReason: 'user_stop', signal: 'SIGTERM' },
    });
    expect(await registry.list()).toEqual([]);
  });

  it('keeps the first terminal outcome for an explicitly owned session', async () => {
    const registry = registryFor('/repo/main');
    await registry.register(inputFor('api', 1));
    await registry.complete('api', { reason: 'stopped', code: null, signal: 'SIGTERM' }, 'session-a');

    await registry.complete('api', { reason: 'signaled', code: null, signal: 'SIGTERM' }, 'session-a');

    expect((await registry.get('api', 'session-a'))?.exit?.reason).toBe('stopped');
  });
});
