import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { laneAuthority } from '../../../../../src/server/directHarnessRuntimeAuthority';
import type { LaneRuntimeScope } from '../../../../../src/server/directHarnessRuntimeScope';
import { createDispose } from '../../../../../src/server/directHarnessRuntimeSession';
import { armStopRelease, markStopped } from '../../../../../src/server/directHarnessRuntimeStopHold';
import { STOP_HOLD_TTL_MS, type HeldQueue } from '../../../../../src/services/durableQueue';

function lane(record: HeldQueue) {
  return {
    attached: true,
    state: {},
    options: {},
    toolBoundaryQueue: [],
    laneWaiters: new Set(),
    receipts: { dispose() {} },
    executionGrants: new Map(),
    operationGrants: new Map(),
    snapshotValidators: new Map(),
    resolveExited() {},
    guardUserAdmission() {},
    readRecord: async () => ({ ...record }),
    changeRecord: async (change: (r: HeldQueue) => unknown) => change(record),
    publish: async () => {},
    dispatch: vi.fn(async () => {}),
  } as unknown as LaneRuntimeScope<undefined>;
}
function stopped() {
  const record = { paused: true, held: [], revision: 0 } as unknown as HeldQueue;
  markStopped(record);
  return record;
}
beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

it('does not install a timer when disposed during the record read', async () => {
  const scope = lane(stopped());
  const arm = armStopRelease(scope);
  await createDispose(scope)();
  await arm;
  expect(vi.getTimerCount()).toBe(0);
});

it('supersedes stale reads and cancels on Resume and immediate disposal', async () => {
  const record = stopped();
  const scope = lane(record);
  let resolve!: (record: HeldQueue) => void;
  const pending = new Promise<HeldQueue>((done) => {
    resolve = done;
  });
  const stale = { ...record };
  vi.spyOn(scope, 'readRecord').mockReturnValueOnce(pending);
  const older = armStopRelease(scope);
  await armStopRelease(scope);
  await armStopRelease(scope);
  expect(vi.getTimerCount()).toBe(1);
  await laneAuthority(scope).resumeQueue();
  resolve(stale);
  await older;
  expect(vi.getTimerCount()).toBe(0);
  markStopped(record);
  await armStopRelease(scope);
  const closing = createDispose(scope)();
  expect(vi.getTimerCount()).toBe(0);
  await closing;
});

it('recovers the original Stop deadline across three detachments', async () => {
  const record = stopped();
  const started = record.stoppedAt;
  for (let cycle = 0; cycle < 3; cycle++) {
    const scope = lane(record);
    await armStopRelease(scope);
    expect(vi.getTimerCount()).toBe(1);
    await createDispose(scope)();
    expect(vi.getTimerCount()).toBe(0);
    expect(record.stoppedAt).toBe(started);
    await vi.advanceTimersByTimeAsync(100);
  }
  const recovered = lane(record);
  await armStopRelease(recovered);
  await vi.advanceTimersByTimeAsync(STOP_HOLD_TTL_MS - 300);
  expect(record.stopped).toBe(true);
  await vi.advanceTimersByTimeAsync(1);
  expect(recovered.dispatch).toHaveBeenCalledTimes(1);
  expect(record.stopped).toBeUndefined();
  expect(vi.getTimerCount()).toBe(0);
});
