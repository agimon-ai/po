import { Effect, Semaphore } from 'effect';
import { describe, expect, it } from 'vitest';

import { createChildRunSupervisor } from '../../../../../src/systems/child/adapters/childRunSupervisor';

describe('createChildRunSupervisor', () => {
  it('caps concurrent turns via the shared semaphore and drains FiberMap to 0', async () => {
    const semaphore = Semaphore.makeUnsafe(2);
    const supervisor = createChildRunSupervisor({ semaphore });
    let inFlight = 0;
    let peak = 0;
    let closedLanes = 0;

    const runs = Array.from({ length: 6 }, (_, index) =>
      supervisor.run({
        runId: `run-${index}`,
        openLane: async () => `lane-${index}`,
        runTurn: async (lane) => {
          inFlight += 1;
          peak = Math.max(peak, inFlight);
          await new Promise((resolve) => setTimeout(resolve, 15));
          inFlight -= 1;
          return lane;
        },
        closeLane: async () => {
          closedLanes += 1;
        },
      }),
    );

    const results = await Promise.all(runs);
    expect(results).toHaveLength(6);
    expect(peak).toBeLessThanOrEqual(2);
    expect(closedLanes).toBe(6);
    expect(supervisor.activeCount()).toBe(0);
    expect(await supervisor.close()).toBe(true);
  });

  it('interrupts active turns on close, runs closeLane, and rejects new turns', async () => {
    const supervisor = createChildRunSupervisor({ drainTimeoutMs: 500 });
    let aborted = false;
    let laneClosed = false;
    let startedResolve!: () => void;
    const started = new Promise<void>((resolve) => {
      startedResolve = resolve;
    });

    const pending = supervisor.run({
      runId: 'stuck-run',
      openLane: async () => 'lane-stuck',
      runTurn: async (_lane, signal) => {
        startedResolve();
        await new Promise<void>((_resolve, reject) => {
          signal.addEventListener(
            'abort',
            () => {
              aborted = true;
              reject(new Error('aborted'));
            },
            { once: true },
          );
        });
      },
      closeLane: async () => {
        laneClosed = true;
      },
    });

    await started;
    expect(supervisor.activeCount()).toBe(1);

    const drained = await supervisor.close();
    expect(drained).toBe(true);
    await expect(pending).rejects.toThrow();
    expect(aborted).toBe(true);
    expect(laneClosed).toBe(true);
    expect(supervisor.activeCount()).toBe(0);

    await expect(
      supervisor.run({
        runId: 'after-close',
        openLane: async () => 'lane',
        runTurn: async () => 'ok',
        closeLane: async () => undefined,
      }),
    ).rejects.toThrow('closed');
  });

  it('preserves the original error thrown by a failing turn', async () => {
    const supervisor = createChildRunSupervisor();
    const boom = new Error('turn exploded');
    await expect(
      supervisor.run({
        runId: 'fail-run',
        openLane: async () => 'lane',
        runTurn: async () => {
          throw boom;
        },
        closeLane: async () => undefined,
      }),
    ).rejects.toBe(boom);
    expect(supervisor.activeCount()).toBe(0);
    await supervisor.close();
  });

  it('surfaces a defect as itself, never as an interruption', async () => {
    const defect = new Error('supervisor bug');
    // A permit source that dies once the guarded work ends stands in for any defect inside the supervised Effect.
    const dying = {
      withPermits: () => (work: Effect.Effect<unknown, unknown>) => Effect.flatMap(work, () => Effect.die(defect)),
    } as unknown as Semaphore.Semaphore;
    const supervisor = createChildRunSupervisor({ semaphore: dying });
    let laneClosed = false;
    await expect(
      supervisor.run({
        runId: 'defect-run',
        openLane: async () => 'lane',
        runTurn: async () => 'unreachable',
        closeLane: async () => {
          laneClosed = true;
        },
      }),
    ).rejects.toBe(defect);
    expect(laneClosed).toBe(true);
    await supervisor.close();
  });
});
