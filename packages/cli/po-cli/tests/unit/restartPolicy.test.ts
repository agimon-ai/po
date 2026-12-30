import { describe, expect, it } from 'vitest';

import { nextRestart, nextSupervisedRestart, RECYCLE_EXIT_CODE } from '../../src/bin/restartPolicy';
import { UNCAUGHT_EXIT_CODE } from '../../src/cli/server/processGuards';

describe('shared server restart policy', () => {
  it('counts fatal software failures as crashes', () => {
    expect(UNCAUGHT_EXIT_CODE).toBe(70);
    expect(nextRestart(UNCAUGHT_EXIT_CODE, [], 123)).toEqual({ delayMs: 250, crashes: [123] });
  });

  it('recycles immediately without counting a crash', () => {
    expect(nextRestart(RECYCLE_EXIT_CODE, [1, 2], 3)).toEqual({ delayMs: 0, crashes: [1, 2] });
  });

  it('uses the approved backoff and stops after five crashes in two minutes', () => {
    let crashes: number[] = [];
    for (const [now, delayMs] of [250, 1_000, 4_000, 15_000, 15_000].entries()) {
      const decision = nextRestart(now === 0 ? null : 1, crashes, now);
      expect(decision?.delayMs).toBe(delayMs);
      crashes = decision!.crashes;
    }
    expect(nextRestart(1, crashes, 5)).toBeUndefined();
    expect(nextRestart(1, crashes, 120_004)).toEqual({ delayMs: 250, crashes: [120_004] });
  });

  it('rate-limits pathological exit-75 recycle loops separately from crash budget', () => {
    const policy = {
      backoffMs: [100, 1_000],
      crashLoopLimit: 2,
      crashLoopWindowMs: 10_000,
      recycleLoopLimit: 2,
      recycleLoopWindowMs: 1_000,
      recycleBackoffMs: [0, 250],
    };
    const first = nextSupervisedRestart(RECYCLE_EXIT_CODE, { crashes: [], recycles: [] }, 0, policy);
    expect(first).toEqual({ stop: false, kind: 'recycle', delayMs: 0, crashes: [], recycles: [0] });
    const second = nextSupervisedRestart(RECYCLE_EXIT_CODE, { crashes: [], recycles: [0] }, 100, policy);
    expect(second).toEqual({ stop: false, kind: 'recycle', delayMs: 250, crashes: [], recycles: [0, 100] });
    const third = nextSupervisedRestart(RECYCLE_EXIT_CODE, { crashes: [], recycles: [0, 100] }, 200, policy);
    expect(third).toEqual({ stop: true, reason: 'recycle-loop', crashes: [], recycles: [0, 100, 200] });
    // After the recycle window passes, recycling resumes without exhausting the crash budget.
    const afterWindow = nextSupervisedRestart(
      RECYCLE_EXIT_CODE,
      { crashes: [500], recycles: [0, 100, 200] },
      2_000,
      policy,
    );
    expect(afterWindow).toEqual({ stop: false, kind: 'recycle', delayMs: 0, crashes: [500], recycles: [2_000] });
  });

  it('stops with crash-loop reason when crash budget is exhausted', () => {
    const policy = {
      backoffMs: [100],
      crashLoopLimit: 1,
      crashLoopWindowMs: 1_000,
    };
    const first = nextSupervisedRestart(1, { crashes: [], recycles: [0] }, 10, policy);
    expect(first).toEqual({ stop: false, kind: 'crash', delayMs: 100, crashes: [10], recycles: [0] });
    const second = nextSupervisedRestart(1, { crashes: [10], recycles: [0] }, 20, policy);
    expect(second).toEqual({ stop: true, reason: 'crash-loop', crashes: [10, 20], recycles: [0] });
  });
});
