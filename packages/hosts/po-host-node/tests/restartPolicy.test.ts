import { describe, expect, it } from 'vitest';

import { nextRestart, nextSupervisedRestart, RECYCLE_EXIT_CODE } from '../src/exports/restartPolicy';

const policy = {
  backoffMs: [100, 1_000],
  crashLoopLimit: 2,
  crashLoopWindowMs: 1_000,
  recycleLoopLimit: 1,
  recycleLoopWindowMs: 1_000,
};

describe('restart policy', () => {
  it('restarts a recycle immediately without counting it as a crash', () => {
    expect(nextRestart(RECYCLE_EXIT_CODE, [1, 2], 3, policy)).toEqual({ delayMs: 0, crashes: [1, 2] });
  });

  it('backs off on repeated crashes and gives up past the crash-loop limit', () => {
    expect(nextRestart(1, [], 0, policy)).toEqual({ delayMs: 100, crashes: [0] });
    expect(nextRestart(null, [0], 10, policy)).toEqual({ delayMs: 1_000, crashes: [0, 10] });
    expect(nextRestart(1, [0, 10], 20, policy)).toBeUndefined();
  });

  it('forgets crashes older than the window', () => {
    expect(nextRestart(1, [0, 10], 2_000, policy)).toEqual({ delayMs: 100, crashes: [2_000] });
  });

  it('stops a recycle loop on its own limit', () => {
    expect(nextSupervisedRestart(RECYCLE_EXIT_CODE, { crashes: [], recycles: [0] }, 10, policy)).toEqual({
      stop: true,
      reason: 'recycle-loop',
      crashes: [],
      recycles: [0, 10],
    });
    expect(nextSupervisedRestart(1, { crashes: [], recycles: [0] }, 10, policy)).toMatchObject({
      stop: false,
      kind: 'crash',
    });
  });
});
