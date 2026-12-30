import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import type { RunnerLaunchOperations } from '../../../src/exports/launch';
import { NodeLifeline } from '../../../src/services/lifeline';
import { connectLifeline } from '../../../src/services/lifeline/client';
import { cleanupRunnerSession, createRunnerHost, type RunnerHostSession } from '../../../src/services/runnerHost';
import { RunnerPaths } from '../../../src/services/runnerPaths';
import type { IRunnerPaths } from '../../../src/services/runnerPaths/type';
import { type ProcessRegistryPort } from '../../../src/services/runnerRegistry';
import type { IClock } from '../../../src/types/clock';
import { createTestRunnerPlatform } from '../../helpers/platform';

const STATUS_POLL_MS = 500;
const HISTORY_SWEEP_MS = 600_000;

/** Timers that fire only when the test moves time on. */
function manualClock() {
  let now = 0;
  const timers = new Set<{ readonly at: number; readonly run: () => void }>();
  const clock: IClock = {
    now: () => now,
    after(ms, run) {
      const timer = { at: now + ms, run };
      timers.add(timer);
      return () => void timers.delete(timer);
    },
  };
  return {
    clock,
    pending: () => timers.size,
    /** Moves time on, runs what fell due, and lets the passes it started settle. */
    async advance(ms: number) {
      now += ms;
      for (const timer of [...timers].filter((candidate) => candidate.at <= now)) {
        timers.delete(timer);
        timer.run();
      }
      await new Promise((resolve) => setTimeout(resolve, 0));
    },
  };
}

function registry() {
  return {
    processStatus: vi.fn(async () => false),
    registerProcess: vi.fn(),
    releaseProcess: vi.fn(),
    listProcesses: vi.fn(),
    close: vi.fn(),
  } as unknown as ProcessRegistryPort & { close: ReturnType<typeof vi.fn> };
}

function session(sessionId: string, store = '/store') {
  const sweepHistoryAsync = vi.fn(async (_ttl: number, _now?: number, _live?: ReadonlySet<string>) => ({
    removed: [],
    errors: [],
  }));
  return {
    sessionId,
    paths: { storeDirectory: () => store, sweepHistory: vi.fn(), sweepHistoryAsync } as unknown as IRunnerPaths,
    historyTtlMs: 1_000,
    refresh: vi.fn(async () => undefined),
    reclaimOrphans: vi.fn(async () => undefined),
    sweepHistoryAsync,
  } satisfies RunnerHostSession & Record<string, unknown>;
}

function hostWith(time: ReturnType<typeof manualClock>, processRegistry = registry()) {
  return createRunnerHost({
    processRegistry,
    clock: time.clock,
    statusPollMs: STATUS_POLL_MS,
    historySweepMs: HISTORY_SWEEP_MS,
    onWarning: vi.fn(),
  });
}

describe('createRunnerHost', () => {
  it('refreshes every attached session in turn on one timer, never two passes at once', async () => {
    const time = manualClock();
    const host = hostWith(time);
    const first = session('first');
    const second = session('second');
    const detachFirst = host.attach(first);
    host.attach(second);

    await time.advance(STATUS_POLL_MS);
    expect([first.refresh.mock.calls.length, second.refresh.mock.calls.length]).toEqual([1, 1]);

    detachFirst();
    let finish!: () => void;
    second.refresh.mockImplementationOnce(
      () => new Promise<undefined>((resolve) => (finish = () => resolve(undefined))),
    );
    await time.advance(STATUS_POLL_MS);
    // The pass is still running, so the next one waits for it rather than starting beside it.
    await time.advance(STATUS_POLL_MS);
    expect([first.refresh.mock.calls.length, second.refresh.mock.calls.length]).toEqual([1, 2]);
    finish();
    await time.advance(0);
    await time.advance(STATUS_POLL_MS);
    expect(second.refresh).toHaveBeenCalledTimes(3);
    await host.dispose();
  });

  it('sweeps each runner store once, sparing every session attached to it', async () => {
    const time = manualClock();
    const host = hostWith(time);
    const first = session('first', '/store-a');
    const second = session('second', '/store-a');
    const other = session('other', '/store-b');
    for (const attached of [first, second, other]) host.attach(attached);
    // The first attach starts a sweep of its own; let it finish before the periodic one is due.
    await time.advance(0);
    first.sweepHistoryAsync.mockClear();

    await time.advance(HISTORY_SWEEP_MS);
    expect(first.sweepHistoryAsync).toHaveBeenCalledExactlyOnceWith(
      1_000,
      HISTORY_SWEEP_MS,
      new Set(['first', 'second']),
    );
    expect(second.sweepHistoryAsync).not.toHaveBeenCalled();
    expect(other.sweepHistoryAsync).toHaveBeenCalledExactlyOnceWith(1_000, HISTORY_SWEEP_MS, new Set(['other']));
    await host.dispose();
  });

  it('reclaims orphaned runners once per host, when the first session attaches', async () => {
    const time = manualClock();
    const host = hostWith(time);
    const first = session('first');
    const second = session('second');
    host.attach(first);
    host.attach(second);
    expect(first.reclaimOrphans).toHaveBeenCalledOnce();
    expect(second.reclaimOrphans).not.toHaveBeenCalled();
    await host.dispose();
  });

  it('borrows the host registry without disposing it', async () => {
    const time = manualClock();
    const processRegistry = registry();
    const host = hostWith(time, processRegistry);
    const first = session('first');
    host.attach(first);
    expect(host.processRegistry).toBe(processRegistry);
    expect(processRegistry.close).not.toHaveBeenCalled();

    // Disposed mid-pass: it waits for the pass, and nothing is armed after it.
    let finish!: () => void;
    first.refresh.mockImplementationOnce(
      () => new Promise<undefined>((resolve) => (finish = () => resolve(undefined))),
    );
    await time.advance(STATUS_POLL_MS);
    const disposed = host.dispose();
    finish();
    await disposed;
    expect(processRegistry.close).not.toHaveBeenCalled();
    expect(time.pending()).toBe(0);
    expect(() => host.attach(session('late'))).toThrow('disposed');
  });
});

/** A session's local launch handle; the host only stores it. */
function launchHandle(): RunnerLaunchOperations {
  return {
    start: vi.fn(),
    get: vi.fn(),
    list: vi.fn(),
    stop: vi.fn(),
    logs: vi.fn(),
    onChange: vi.fn(),
  };
}

describe('createRunnerHost owner registry', () => {
  it('hands back the launch handle a session registered and nothing for any other session', async () => {
    const host = hostWith(manualClock());
    const launch = launchHandle();
    host.registerOwner('owner', launch);
    expect(host.getOwner('owner')).toBe(launch);
    expect(host.getOwner('other')).toBeUndefined();
    await host.dispose();
  });

  it('forgets a registration once its unregister runs, and tolerates a second run', async () => {
    const host = hostWith(manualClock());
    const unregister = host.registerOwner('owner', launchHandle());
    unregister();
    expect(host.getOwner('owner')).toBeUndefined();
    expect(() => unregister()).not.toThrow();
    await host.dispose();
  });

  it('lets a replacement win and fences the replaced registration from removing it', async () => {
    const host = hostWith(manualClock());
    const first = launchHandle();
    const second = launchHandle();
    const unregisterFirst = host.registerOwner('owner', first);
    const unregisterSecond = host.registerOwner('owner', second);
    expect(host.getOwner('owner')).toBe(second);
    unregisterFirst();
    expect(host.getOwner('owner')).toBe(second);
    unregisterSecond();
    expect(host.getOwner('owner')).toBeUndefined();
    await host.dispose();
  });

  it('fences by registration, not by handle, when the same handle registers again', async () => {
    const host = hostWith(manualClock());
    const launch = launchHandle();
    const unregisterFirst = host.registerOwner('owner', launch);
    const unregisterSecond = host.registerOwner('owner', launch);
    unregisterFirst();
    expect(host.getOwner('owner')).toBe(launch);
    unregisterSecond();
    expect(host.getOwner('owner')).toBeUndefined();
    await host.dispose();
  });

  it('keeps one registration per session, so one session unregistering leaves the others', async () => {
    const host = hostWith(manualClock());
    const a = launchHandle();
    const b = launchHandle();
    const unregisterA = host.registerOwner('a', a);
    host.registerOwner('b', b);
    unregisterA();
    expect(host.getOwner('a')).toBeUndefined();
    expect(host.getOwner('b')).toBe(b);
    await host.dispose();
  });

  it('clears registrations and refuses new ones once disposed', async () => {
    const host = hostWith(manualClock());
    const unregister = host.registerOwner('owner', launchHandle());
    await host.dispose();
    expect(host.getOwner('owner')).toBeUndefined();
    expect(() => host.registerOwner('late', launchHandle())).toThrow('disposed');
    expect(host.getOwner('late')).toBeUndefined();
    expect(() => unregister()).not.toThrow();
  });

  it('does not share owners between hosts', async () => {
    const first = hostWith(manualClock());
    const second = hostWith(manualClock());
    const launch = launchHandle();
    first.registerOwner('owner', launch);
    expect(second.getOwner('owner')).toBeUndefined();
    await first.dispose();
    second.registerOwner('owner', launch);
    expect(second.getOwner('owner')).toBe(launch);
    await second.dispose();
  });
});

describe('cleanupRunnerSession', () => {
  it('releases only matching session and owner records before purging files', async () => {
    const events: string[] = [];
    const record = {
      resourceKey: 'po-runner:owned',
      pid: 123,
      generation: 3,
      leaseId: 'lease-original',
      processStartId: 'start',
      commandSummary: 'cmd',
      pgid: null,
      isGroupLeader: false,
      metadata: { repositoryPath: '/repo', sessionId: 'session-a', hostPid: 42 },
    };
    const processRegistry = registry();
    vi.mocked(processRegistry.listProcesses).mockResolvedValue([
      record,
      { ...record, metadata: { repositoryPath: '/repo', sessionId: 'other', hostPid: 42 } },
      { ...record, metadata: { repositoryPath: '/repo', sessionId: 'session-a', hostPid: 99 } },
    ] as Awaited<ReturnType<ProcessRegistryPort['listProcesses']>>);
    vi.mocked(processRegistry.releaseProcess).mockImplementation(async () => {
      events.push('release');
      return true;
    });
    const paths = {
      repositoryPath: () => '/repo',
      stateDirectory: () => '/temp/runs',
      removeSessionFiles: async () => {
        events.push('purge');
      },
    } as unknown as IRunnerPaths;
    await cleanupRunnerSession({
      sessionId: 'session-a',
      ownerPid: 42,
      paths,
      processRegistry,
      processControl: { isAlive: () => false, signalGroup: vi.fn() },
      platform: createTestRunnerPlatform(),
    });
    expect(events).toEqual(['release', 'purge']);
    expect(processRegistry.releaseProcess).toHaveBeenCalledTimes(1);
    expect(processRegistry.releaseProcess).toHaveBeenCalledWith({ leaseId: 'lease-original', generation: 3 });
  });

  it('does not purge when process release fails', async () => {
    const processRegistry = registry();
    vi.mocked(processRegistry.listProcesses).mockResolvedValue([
      {
        resourceKey: 'po-runner:owned',
        leaseId: 'lease',
        generation: 1,
        processStartId: 'start',
        commandSummary: 'cmd',
        pgid: null,
        isGroupLeader: false,
        pid: 123,
        metadata: { repositoryPath: '/repo', sessionId: 'session-a' },
      },
    ] as Awaited<ReturnType<ProcessRegistryPort['listProcesses']>>);
    vi.mocked(processRegistry.releaseProcess).mockResolvedValue(false);
    const removeSessionFiles = vi.fn();
    const paths = {
      repositoryPath: () => '/repo',
      stateDirectory: () => '/temp/runs',
      removeSessionFiles,
    } as unknown as IRunnerPaths;
    await expect(
      cleanupRunnerSession({
        sessionId: 'session-a',
        paths,
        processRegistry,
        processControl: { isAlive: () => false, signalGroup: vi.fn() },
        platform: createTestRunnerPlatform(),
      }),
    ).rejects.toThrow('stale lease');
    expect(removeSessionFiles).not.toHaveBeenCalled();
  });

  it('fences old graceful disposal after a replacement lifeline has armed in the same process', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-restart-'));
    const platform = createTestRunnerPlatform(directory);
    const paths = new RunnerPaths(directory, { PO_SESSION_TEMP_DIR: directory, PO_SESSION_ID: 'session-a' }, platform);
    const predecessor = new NodeLifeline(paths, undefined, undefined, platform);
    const successor = new NodeLifeline(paths, undefined, undefined, platform);
    try {
      await predecessor.arm('session-a');
      const previousGeneration = predecessor.generation();
      const replacementSocket = await successor.arm('session-a');
      fs.writeFileSync(paths.logPathFor('replacement'), 'keep');
      await predecessor.dispose();
      const processRegistry = registry();
      await cleanupRunnerSession({
        sessionId: 'session-a',
        paths,
        processRegistry,
        ownerPid: process.pid,
        generation: previousGeneration,
        platform,
      });
      expect(processRegistry.listProcesses).not.toHaveBeenCalled();
      expect(fs.readFileSync(paths.logPathFor('replacement'), 'utf8')).toBe('keep');
      const connection = connectLifeline(replacementSocket as string, platform);
      await new Promise<void>((resolve, reject) => {
        connection.on('connect', () => resolve());
        connection.on('error', (error) => reject(error));
      });
      connection.destroy();
    } finally {
      await predecessor.dispose();
      await successor.dispose();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it('does not let a predecessor observer clean a restarted session', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-generation-'));
    try {
      fs.writeFileSync(path.join(directory, '.owner'), 'successor');
      const processRegistry = registry();
      const removeSessionFiles = vi.fn();
      const paths = { stateDirectory: () => directory, removeSessionFiles } as unknown as IRunnerPaths;
      await cleanupRunnerSession({
        sessionId: 'session-a',
        generation: 'predecessor',
        paths,
        processRegistry,
        platform: createTestRunnerPlatform(directory),
      });
      expect(processRegistry.listProcesses).not.toHaveBeenCalled();
      expect(removeSessionFiles).not.toHaveBeenCalled();
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });
});
