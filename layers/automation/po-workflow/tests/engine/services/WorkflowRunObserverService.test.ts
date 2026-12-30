import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { WorkflowRunRecord } from '../../../src/schemas/workflowEngine';
import { PROGRESS_EVENT_KIND } from '../../../src/services/WorkflowProgressService';
import { WorkflowRegistryService } from '../../../src/services/WorkflowRegistryService';
import {
  WorkflowRegistryObserverService,
  WorkflowRunObserverService,
} from '../../../src/services/WorkflowRunObserverService';
import type {
  WorkflowRunObserverEventName,
  WorkflowRunObserverOptions,
  WorkflowWatchFactory,
} from '../../../src/services/WorkflowRunObserverService/types';
import { createUnmountedWorkflowInvocation } from '../../../src/services/workflowRuntime';
import { createTestWorkflowRuntime, seedRunRecord } from '../../helpers/workflowRuntime';

const WORKSPACE = 'observer-tests';
const RUN_KEY = 'auth-run';

/** Never fires on its own, so every sweep in these tests is one the test asked for. */
const inertWatch: WorkflowWatchFactory = () => ({ close: () => {} });

function runRecord(overrides: Partial<WorkflowRunRecord> = {}): WorkflowRunRecord {
  return {
    displayName: 'auth',
    dryRun: false,
    runId: '11111111-1111-4111-8111-111111111111',
    runKey: RUN_KEY,
    stage: 'running',
    startedAt: '2026-01-01T00:00:00.000Z',
    workflowPath: '/repo/auth.workflow.yml',
    workspace: WORKSPACE,
    ...overrides,
  };
}

describe('WorkflowRunObserverService', () => {
  let home: string;
  let runtime: ReturnType<typeof createTestWorkflowRuntime>;
  let registry: WorkflowRegistryService;
  let observer: WorkflowRunObserverService | undefined;

  beforeEach(() => {
    home = resolve(tmpdir(), `workflow-observer-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    mkdirSync(home, { recursive: true });
    // A fresh store per test, so one test's runs never appear in the next.
    runtime = createTestWorkflowRuntime({
      cwd: tmpdir(),
      homeDirectory: tmpdir(),
      temporaryDirectory: tmpdir(),
      baseEnvironment: {},
    });
    registry = new WorkflowRegistryService(runtime, home);
  });

  afterEach(() => {
    observer?.dispose();
    observer = undefined;
    rmSync(home, { recursive: true, force: true });
  });

  function runDir(runKey = RUN_KEY): Promise<string> {
    return registry.runDirectoryFor({ runKey, workspace: WORKSPACE });
  }

  async function writeRun(record: WorkflowRunRecord): Promise<void> {
    mkdirSync(await runDir(record.runKey), { recursive: true });
    await seedRunRecord(registry, record);
  }

  async function appendProgress(event: Record<string, unknown>, runId = runRecord().runId!): Promise<void> {
    await runtime.workflowStore!()!.appendEvent(runId, { kind: PROGRESS_EVENT_KIND, payload: event });
  }

  /** Collect every event in arrival order, so ordering can be asserted. */
  function record(service: WorkflowRunObserverService): Array<[WorkflowRunObserverEventName, unknown]> {
    const seen: Array<[WorkflowRunObserverEventName, unknown]> = [];
    for (const name of ['runStarted', 'runUpdated', 'job', 'step', 'runFinished'] as const) {
      service.on(name, (event) => seen.push([name, event]));
    }
    return seen;
  }

  function create(options: WorkflowRunObserverOptions = {}): WorkflowRunObserverService {
    observer = new WorkflowRunObserverService(registry, { watch: inertWatch, ...options });
    return observer;
  }

  it('reports a run that appears, and its transitions, exactly once', async () => {
    const service = create();
    const seen = record(service);
    await service.start();
    expect(seen).toHaveLength(0);

    await writeRun(runRecord());
    await appendProgress({ at: 't1', type: 'job', status: 'running', job: 'build', index: 0, total: 2 });
    await service.refresh();

    expect(seen.map(([name]) => name)).toEqual(['runStarted', 'job']);
    expect(seen[1][1]).toMatchObject({ job: 'build', phase: 'job', runKey: RUN_KEY, status: 'running' });

    // A sweep with nothing new must say nothing.
    await service.refresh();
    expect(seen).toHaveLength(2);

    await appendProgress({ at: 't2', type: 'step', status: 'running', job: 'build', step: 'nx build' });
    await service.refresh();

    expect(seen).toHaveLength(3);
    expect(seen[2]).toMatchObject(['step', { job: 'build', step: 'nx build' }]);
  });

  it('classifies the pre and post blocks as phases rather than jobs', async () => {
    const service = create();
    const seen = record(service);
    await service.start();

    await writeRun(runRecord());
    await appendProgress({ at: 't1', type: 'step', status: 'running', job: 'pre', step: 'Install' });
    await appendProgress({ at: 't2', type: 'step', status: 'running', job: 'post', step: 'Cleanup' });
    await appendProgress({ at: 't3', type: 'step', status: 'running', job: 'build', step: 'Compile' });
    await service.refresh();

    expect(seen.filter(([name]) => name === 'step').map(([, event]) => (event as { phase: string }).phase)).toEqual([
      'pre',
      'post',
      'job',
    ]);
  });

  it('follows a run into its terminal stage', async () => {
    const service = create();
    const seen = record(service);
    await service.start();

    await writeRun(runRecord());
    await service.refresh();
    seen.length = 0;

    // Progress belongs to the run, not to its stage, so it is still read after the stage moves.
    await appendProgress({ at: 't1', type: 'job', status: 'completed', job: 'build' });
    await writeRun(runRecord({ stage: 'completed', outcome: 'success', finishedAt: '2026-01-01T00:05:00.000Z' }));
    await service.refresh();

    // The failing or final transition arrives before the finish, so a reader
    // renders the last step before the verdict.
    expect(seen.map(([name]) => name)).toEqual(['job', 'runUpdated', 'runFinished']);
    expect(seen[2][1]).toMatchObject({ outcome: 'success', runKey: RUN_KEY, stage: 'completed' });

    // Dropped once terminal, so it is never reported again.
    await service.refresh();
    expect(seen).toHaveLength(3);
  });

  it('reports a run whose process died as finished', async () => {
    const service = create();
    const seen = record(service);
    await service.start();

    await writeRun(runRecord({ pid: process.pid }));
    await service.refresh();
    seen.length = 0;

    await writeRun(runRecord({ pid: 999_999 }));
    await service.refresh();

    // The dead process will never write a terminal record, so the observer
    // is the only thing that can tell a waiting host the run is over.
    expect(seen.map(([name]) => name)).toEqual(['runUpdated', 'runFinished']);
    expect(seen[1][1]).toMatchObject({ outcome: 'interrupted', runKey: RUN_KEY, stage: 'error' });

    await service.refresh();
    expect(seen).toHaveLength(2);
  });

  it('reports a record change while the run is still going', async () => {
    const service = create();
    const seen = record(service);
    await service.start();

    await writeRun(runRecord());
    await service.refresh();
    seen.length = 0;

    await writeRun(runRecord({ executionState: 'paused' }));
    await service.refresh();

    expect(seen).toHaveLength(1);
    expect(seen[0][0]).toBe('runUpdated');
    expect((seen[0][1] as { record: WorkflowRunRecord }).record.executionState).toBe('paused');
  });

  it('treats runs that finished before it started as history, not news', async () => {
    // The registry holds every run the machine ever completed. Announcing them
    // on subscribe would flood a session with other people's finished work.
    await writeRun(runRecord({ runKey: 'old-run', stage: 'completed', outcome: 'success' }));
    await writeRun(runRecord({ runId: '22222222-2222-4222-8222-222222222222', runKey: 'live-run' }));

    const service = create();
    const seen = record(service);
    await service.start();

    expect(seen.map(([name]) => name)).toEqual(['runStarted']);
    expect((seen[0][1] as { runKey: string }).runKey).toBe('live-run');

    // And it stays history. A finished run is in the registry forever, so a
    // sweep that treats an untracked terminal record as new would re-announce
    // every run the machine has ever completed, on every sweep.
    await service.refresh();
    await service.refresh();
    expect(seen).toHaveLength(1);
  });

  it('announces a run that started and finished inside one sweep', async () => {
    // The flip side of the history rule: a short run is never seen in the
    // running stage, so it has to be admitted on its finish timestamp.
    const service = create();
    const seen = record(service);
    await service.start();

    await writeRun(
      runRecord({
        finishedAt: new Date(Date.now() + 1_000).toISOString(),
        outcome: 'success',
        stage: 'completed',
      }),
    );
    await service.refresh();

    expect(seen.map(([name]) => name)).toEqual(['runStarted', 'runFinished']);

    // Reported once, not on every sweep afterwards.
    await service.refresh();
    expect(seen).toHaveLength(2);
  });

  it('reports only the runs the caller owns', async () => {
    await writeRun(runRecord({ env: { PO_SESSION_ID: 'mine' } }));
    await writeRun(
      runRecord({
        env: { PO_SESSION_ID: 'theirs' },
        runId: '33333333-3333-4333-8333-333333333333',
        runKey: 'foreign-run',
      }),
    );

    const service = create({ recordFilter: (candidate: WorkflowRunRecord) => candidate.env?.PO_SESSION_ID === 'mine' });
    const seen = record(service);
    await service.start();

    expect(seen).toHaveLength(1);
    expect((seen[0][1] as { runKey: string }).runKey).toBe(RUN_KEY);
  });

  it('follows the store without watching the filesystem', async () => {
    const subscribe = vi.spyOn(registry, 'watchRuns');
    observer = new WorkflowRunObserverService(registry, { debounceMs: 0, reconcileIntervalMs: 0 });
    const seen = record(observer);
    try {
      await observer.start();
      // Run state and progress live in the database: a registry write wakes the observer.
      await writeRun(runRecord());
      await vi.waitFor(() => expect(seen.map(([name]) => name)).toEqual(['runStarted']));
      expect(subscribe).toHaveBeenCalledTimes(1);
    } finally {
      observer.dispose();
      subscribe.mockRestore();
    }
  });

  it('recovers a change no notification arrived for', async () => {
    // The watch never fires in these tests, which is exactly the dropped-event
    // case: the interval sweep alone has to find the transition.
    const service = create({ reconcileIntervalMs: 10 });
    const seen = record(service);
    await service.start();

    await writeRun(runRecord());
    await appendProgress({ at: 't1', type: 'job', status: 'running', job: 'build' });

    await vi.waitFor(() => expect(seen.map(([name]) => name)).toEqual(['runStarted', 'job']), { timeout: 2_000 });
  });

  it('arms no sweep timer when the host reports every write, and still follows notifications', async () => {
    let notify: (() => void) | undefined;
    const interval = vi.spyOn(globalThis, 'setInterval');
    try {
      const service = create({
        reconcileIntervalMs: 0,
        watch: (_directory, onChange) => {
          notify = onChange;
          return { close: () => undefined };
        },
      });
      const seen = record(service);
      await service.start();
      // A timer here keeps an idle edge Durable Object from ever being evicted.
      expect(interval).not.toHaveBeenCalled();

      await writeRun(runRecord());
      await vi.waitFor(() => expect(notify).toBeDefined());
      notify!();
      await vi.waitFor(() => expect(seen.map(([name]) => name)).toEqual(['runStarted']), { timeout: 2_000 });
    } finally {
      interval.mockRestore();
    }
  });

  it('sweeps again for a change that landed mid-sweep', async () => {
    const service = create();
    const seen = record(service);
    await service.start();
    await writeRun(runRecord());

    // Two overlapping requests must not read the same bytes twice, and the
    // second must not be dropped.
    await Promise.all([service.refresh(), service.refresh()]);

    expect(seen.filter(([name]) => name === 'runStarted')).toHaveLength(1);
  });

  it('releases the sweep lock after a failed progress read and retries without duplicate starts', async () => {
    const service = create();
    const seen = record(service);
    await service.start();
    await writeRun(runRecord());
    await appendProgress({ at: 't1', type: 'job', status: 'running', job: 'build' });
    vi.spyOn(registry, 'readProgressFrom').mockRejectedValueOnce(new Error('store unavailable'));
    await expect(service.refresh()).rejects.toThrow('store unavailable');
    await service.refresh();
    expect(seen.map(([name]) => name)).toEqual(['runStarted', 'job']);
  });

  it('cancels pending notification and periodic sweeps on dispose', async () => {
    let notify: (() => void) | undefined;
    const list = vi.spyOn(registry, 'listRuns');
    const service = create({
      debounceMs: 10,
      reconcileIntervalMs: 10,
      watch: (_path, onChange) => {
        notify = onChange;
        return { close: vi.fn() };
      },
    });
    await service.start();
    notify!();
    service.dispose();
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(list).toHaveBeenCalledOnce();
  });

  it('reports a watch outage once and retries on later sweeps', async () => {
    const warn = vi.fn();
    const failure = new Error('watch unavailable');
    let available = false;
    const watch = vi.fn(() => {
      if (!available) throw failure;
      return { close: vi.fn() };
    });
    const service = create({ watch, logger: { warn } });
    await service.start();
    await service.refresh();
    expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('Registry watch'), failure);
    const failures = watch.mock.calls.length;
    available = true;
    await service.refresh();
    expect(watch).toHaveBeenCalledTimes(failures + 1);
    const attempts = watch.mock.calls.length;
    await service.refresh();
    expect(watch).toHaveBeenCalledTimes(attempts);
  });

  it('keeps sweeping when a subscriber throws', async () => {
    const warn = vi.fn();
    const service = create({ logger: { warn } });
    service.on('runStarted', () => {
      throw new Error('subscriber is broken');
    });
    const next = vi.fn();
    service.on('runStarted', next);
    const finished: unknown[] = [];
    service.on('runFinished', (event) => finished.push(event));
    await service.start();

    await writeRun(runRecord({ stage: 'running' }));
    await service.refresh();
    await writeRun(runRecord({ stage: 'completed', outcome: 'success' }));
    await service.refresh();

    expect(finished).toHaveLength(1);
    expect(next).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('runStarted'), expect.any(Error));
  });

  it('stops reporting once disposed', async () => {
    const service = create();
    const seen = record(service);
    await service.start();
    service.dispose();

    await writeRun(runRecord());
    await service.refresh();

    expect(seen).toHaveLength(0);
  });

  it('shares one registry subscription across observers and closes it after the last one', async () => {
    const original = registry.watchRuns.bind(registry);
    const unwatched = vi.fn();
    const watchRuns = vi.spyOn(registry, 'watchRuns').mockImplementation((listener) => {
      const stop = original(listener);
      return () => {
        unwatched();
        stop();
      };
    });
    const registryObserver = new WorkflowRegistryObserverService();
    const first = new WorkflowRunObserverService(registry, { debounceMs: 0, registryObserver, reconcileIntervalMs: 0 });
    const second = new WorkflowRunObserverService(registry, {
      debounceMs: 0,
      registryObserver,
      reconcileIntervalMs: 0,
    });
    try {
      await Promise.all([first.start(), second.start()]);
      const seen = record(second);
      // A store write wakes both observers without any sweep timer.
      await writeRun(runRecord());
      await vi.waitFor(() => expect(seen.map(([name]) => name)).toContain('runStarted'));
      expect(watchRuns).toHaveBeenCalledOnce();

      first.dispose();
      expect(unwatched).not.toHaveBeenCalled();
      seen.length = 0;
      await writeRun(runRecord({ executionState: 'paused' }));
      await vi.waitFor(() => expect(seen.map(([name]) => name)).toEqual(['runUpdated']));
      second.dispose();
      expect(unwatched).toHaveBeenCalledOnce();
      expect(watchRuns).toHaveBeenCalledOnce();
    } finally {
      first.dispose();
      second.dispose();
      watchRuns.mockRestore();
    }
  });

  it('logs when the observer loop boundary rejects while active', async () => {
    const warn = vi.fn();
    const baseInvocation = createUnmountedWorkflowInvocation();
    const loopError = new Error('loop crashed');
    let calls = 0;
    const invocation: typeof baseInvocation = {
      ...baseInvocation,
      runExit: (effect, options) => {
        calls += 1;
        if (calls === 2) return Promise.reject(loopError);
        return baseInvocation.runExit(effect, options);
      },
    };
    const service = create({ invocation, logger: { warn } });
    await service.start();
    await vi.waitFor(() => expect(warn).toHaveBeenCalledOnce());
    expect(warn).toHaveBeenCalledWith('[po-workflow] Run observer loop failed.', loopError);
  });
});
