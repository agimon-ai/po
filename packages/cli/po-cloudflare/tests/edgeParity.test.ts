import { describe, expect, it, vi } from 'vitest';

import {
  EdgeReloadCoordinator,
  formatEdgeResourceIssue,
  runFencedWorkflowRecovery,
  shouldAcknowledgePluginReload,
} from '../src/composition/pluginMigration';
import { SessionDeadlines } from '../src/composition/sessionDeadlines';

vi.mock('virtual:po-plugin-catalog', () => ({ default: { layers: [] } }));

type DeadlineStorage = ConstructorParameters<typeof SessionDeadlines>[0];

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeDeadlineStorage(): DeadlineStorage {
  let map = new Map<string, unknown>();
  return {
    get: async (key: string) => structuredClone(map.get(key)),
    put: async (key: string, value: unknown) => void map.set(key, structuredClone(value)),
    getAlarm: async () => map.get('alarm') ?? null,
    transaction: async (run: (tx: unknown) => Promise<unknown>) => {
      const pending = structuredClone(map);
      const result = await run({
        get: async (key: string) => pending.get(key),
        put: async (key: string, value: unknown) => void pending.set(key, value),
        delete: async (key: string) => pending.delete(key),
        setAlarm: async (at: number) => void pending.set('alarm', at),
        deleteAlarm: async () => void pending.delete('alarm'),
      });
      map = pending;
      return result;
    },
  } as unknown as DeadlineStorage;
}

describe('EdgeReloadCoordinator', () => {
  it('returns false for a dormant session without booting or triggering reload', async () => {
    const coordinator = new EdgeReloadCoordinator();
    expect(coordinator.active).toBe(false);
    expect(await coordinator.attemptReload()).toBe(false);
    expect(coordinator.requestedGeneration).toBe(0);
    expect(coordinator.isStale()).toBe(false);
  });

  it('defers reload while leases are active and drains immediately when the last lease releases', async () => {
    const coordinator = new EdgeReloadCoordinator();
    const { incarnation, bootGeneration } = coordinator.beginComposition();
    const release = vi.fn(async () => true);
    expect(coordinator.attachReloader(incarnation, bootGeneration, release)).toBe(true);

    const releaseFirst = coordinator.acquireLease();
    const releaseSecond = coordinator.acquireLease();

    expect(await coordinator.attemptReload()).toBe(true);
    expect(coordinator.isStale()).toBe(true);
    expect(release).not.toHaveBeenCalled();

    // Idempotent double release must not drop the second active lease.
    releaseFirst();
    releaseFirst();
    expect(coordinator.activeLeases).toBe(1);
    expect(release).not.toHaveBeenCalled();

    releaseSecond();
    await Promise.resolve();
    await Promise.resolve();
    expect(release).toHaveBeenCalledTimes(1);
    expect(coordinator.isStale()).toBe(false);
    expect(coordinator.appliedGeneration).toBe(coordinator.requestedGeneration);
  });

  it('coalesces repeated invalidations arriving during an in-flight drain to the latest generation', async () => {
    const coordinator = new EdgeReloadCoordinator();
    const { incarnation, bootGeneration } = coordinator.beginComposition();
    const firstGate = deferred<boolean>();
    const release = vi
      .fn<() => Promise<boolean>>()
      .mockImplementationOnce(() => firstGate.promise)
      .mockResolvedValueOnce(true);
    coordinator.attachReloader(incarnation, bootGeneration, release);

    const first = coordinator.attemptReload();
    coordinator.invalidate();
    coordinator.invalidate();
    const followUp = coordinator.notifyIdle();
    const latestGeneration = coordinator.requestedGeneration;

    firstGate.resolve(true);
    await Promise.all([first, followUp]);

    expect(release).toHaveBeenCalledTimes(2);
    expect(coordinator.isStale()).toBe(false);
    expect(coordinator.appliedGeneration).toBe(latestGeneration);
  });

  it('fences stale async reload completions from an obsolete composition incarnation', async () => {
    const coordinator = new EdgeReloadCoordinator();
    const first = coordinator.beginComposition();
    const gate = deferred<boolean>();
    const notices: string[] = [];
    coordinator.attachReloader(first.incarnation, first.bootGeneration, () => gate.promise);

    const oldDrain = coordinator.attemptReload((message) => notices.push(message));
    const oldGeneration = coordinator.requestedGeneration;

    // A replacement composition starts before the old release settles.
    const second = coordinator.beginComposition();
    expect(coordinator.fence(first.incarnation, oldGeneration)).toBe(false);
    expect(coordinator.fence(second.incarnation, coordinator.requestedGeneration)).toBe(true);

    // Late rejection from the old incarnation must be ignored.
    gate.reject(new Error('obsolete failure'));
    await oldDrain;
    expect(notices).toEqual([]);
  });

  it('keeps a new composition stale if an invalidation arrived mid-boot', () => {
    const coordinator = new EdgeReloadCoordinator();
    const { incarnation, bootGeneration } = coordinator.beginComposition();
    const latest = coordinator.invalidate();
    expect(coordinator.attachReloader(incarnation, bootGeneration, async () => true)).toBe(true);
    expect(coordinator.isStale()).toBe(true);
    expect(coordinator.appliedGeneration).toBe(bootGeneration);
    expect(coordinator.requestedGeneration).toBe(latest);
  });
});

describe('shouldAcknowledgePluginReload', () => {
  it('acknowledges only when all sessions succeeded on the current generation', () => {
    expect(shouldAcknowledgePluginReload(true, 3, 3)).toBe(true);
    expect(shouldAcknowledgePluginReload(false, 3, 3)).toBe(false);
    expect(shouldAcknowledgePluginReload(true, 2, 3)).toBe(false);
  });
});

describe('runFencedWorkflowRecovery', () => {
  it('does not read wake state or boot when no workflow-recovery alarm is due', async () => {
    const readWake = vi.fn(async () => ({ sessionId: 's1' }));
    const ensureBooted = vi.fn(async () => ({}));
    const outcome = await runFencedWorkflowRecovery({
      dueGeneration: async () => undefined,
      readWake,
      roleReady: async () => true,
      isBooted: () => false,
      ensureBooted,
      awaitReady: async () => undefined,
      renew: async () => undefined,
      captureIncarnation: () => 1,
      isCurrentIncarnation: () => true,
    });
    expect(outcome).toBe('not-due');
    expect(readWake).not.toHaveBeenCalled();
    expect(ensureBooted).not.toHaveBeenCalled();
  });

  it('preserves alarm ownership when roleReady is false or wake is missing', async () => {
    const renewed: number[] = [];
    const ensureBooted = vi.fn(async () => ({}));

    const missing = await runFencedWorkflowRecovery({
      dueGeneration: async () => 7,
      readWake: async () => undefined,
      roleReady: async () => true,
      isBooted: () => false,
      ensureBooted,
      awaitReady: async () => undefined,
      renew: async (gen) => void renewed.push(gen),
      captureIncarnation: () => 1,
      isCurrentIncarnation: () => true,
    });
    expect(missing).toBe('missing-wake');

    const unready = await runFencedWorkflowRecovery({
      dueGeneration: async () => 8,
      readWake: async () => ({ sessionId: 's1' }),
      roleReady: async () => false,
      isBooted: () => false,
      ensureBooted,
      awaitReady: async () => undefined,
      renew: async (gen) => void renewed.push(gen),
      captureIncarnation: () => 1,
      isCurrentIncarnation: () => true,
    });
    expect(unready).toBe('role-not-ready');
    expect(ensureBooted).not.toHaveBeenCalled();
    expect(renewed).toEqual([7, 8]);
  });

  it('fences superseded composition incarnations after awaiting readiness', async () => {
    let incarnation = 1;
    const readyEntered = deferred<void>();
    const gate = deferred<void>();
    const renewed: number[] = [];

    const promise = runFencedWorkflowRecovery({
      dueGeneration: async () => 11,
      readWake: async () => ({ sessionId: 's1' }),
      roleReady: async () => true,
      isBooted: () => false,
      ensureBooted: async () => ({ id: 'booted' }),
      awaitReady: async () => {
        readyEntered.resolve();
        await gate.promise;
      },
      renew: async (gen) => void renewed.push(gen),
      captureIncarnation: () => incarnation,
      isCurrentIncarnation: (captured) => incarnation === captured,
    });

    await readyEntered.promise;
    incarnation = 2;
    gate.resolve();
    expect(await promise).toBe('superseded');
    expect(renewed).toEqual([11]);
  });

  it('preserves durable workflow-recovery ownership on failure without overwriting newer generations or unrelated slots', async () => {
    const store = makeDeadlineStorage();
    const deadlines = new SessionDeadlines(store);
    await deadlines.workflowRun('run-1', true);
    await deadlines.set('workflow-recovery', 1);
    await deadlines.set('computer', 999_999);
    const issues: string[] = [];

    const outcome = await runFencedWorkflowRecovery({
      dueGeneration: () => deadlines.dueGeneration('workflow-recovery'),
      readWake: async () => ({ sessionId: 's1' }),
      roleReady: async () => true,
      isBooted: () => false,
      ensureBooted: async () => {
        // Simulate a newer alarm generation arriving concurrently before failure.
        await deadlines.set('workflow-recovery', 50_000);
        throw new Error('boot failed');
      },
      awaitReady: async () => undefined,
      renew: (gen) => deadlines.renewWorkflows(gen),
      captureIncarnation: () => 1,
      isCurrentIncarnation: () => true,
      onIssue: (phase) => issues.push(phase),
    });

    expect(outcome).toBe('failed');
    expect(issues).toEqual(['boot']);
    // Newer workflow-recovery slot and unrelated computer slot remain untouched.
    expect(await deadlines.get('workflow-recovery')).toBe(50_000);
    expect(await deadlines.get('computer')).toBe(999_999);
  });
});

describe('formatEdgeResourceIssue', () => {
  it('emits typed Node-parity fields without raw prompts, error bodies, or credentials', () => {
    const report = formatEdgeResourceIssue(
      {
        boundary: 'ws-1',
        provider: 'po-workflow',
        resource: 'workflow-recovery',
        operation: 'acquire',
        affected: 2,
        failures: 3,
      },
      {
        phase: 'acquire',
        scope: 'session',
        node: 'session-1',
        generation: 4,
        buildId: 'signed-in',
        errorName: 'TimeoutError',
      },
    );

    expect(report).toEqual({
      event: 'di.resource_issue',
      phase: 'acquire',
      scope: 'session',
      node: 'session-1',
      generation: 4,
      buildId: 'signed-in',
      boundary: 'ws-1',
      provider: 'po-workflow',
      resource: 'workflow-recovery',
      operation: 'acquire',
      affected: 2,
      failures: 3,
      safeFailure: 'TimeoutError',
    });
    expect(Object.isFrozen(report)).toBe(true);
  });
});
