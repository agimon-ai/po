import { Semaphore } from 'effect';
import { expect, it, vi } from 'vitest';

import { createChildRunSupervisor } from '../../../../../src/systems/child/adapters/childRunSupervisor';

/**
 * Live child lanes versus running child turns. Phase 0 recorded 6 open lanes for 2 running turns, because a lane
 * opened before its turn permit. Phase 2B takes the permit first, so only admitted turns hold a lane.
 */
it('opens a lane only for an admitted turn', async () => {
  const supervisor = createChildRunSupervisor({ semaphore: Semaphore.makeUnsafe(2) });
  let openLanes = 0;
  let running = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const runs = Array.from({ length: 6 }, (_, index) =>
    supervisor.run({
      runId: `run-${index}`,
      openLane: async () => {
        openLanes += 1;
        return index;
      },
      runTurn: async () => {
        running += 1;
        await gate;
        running -= 1;
      },
      closeLane: async () => {
        openLanes -= 1;
      },
    }),
  );

  await vi.waitFor(() => expect(running).toBe(2));
  expect(openLanes).toBe(2);
  expect(supervisor.activeCount()).toBe(6);

  release();
  await Promise.all(runs);
  expect(openLanes).toBe(0);
  expect(supervisor.activeCount()).toBe(0);
  expect(await supervisor.close()).toBe(true);
});
