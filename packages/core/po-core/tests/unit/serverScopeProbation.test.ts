import { describe, expect, it, vi } from 'vitest';

import {
  DEFAULT_PROBATION,
  PoProbationTracker,
  rollbackAfterTrip,
  type PoProbationTrip,
} from '../../src/server/serverScopeProbation';
import type { PoServerPackageFailure } from '../../src/types/server/serverScope';

// Step 5: post-swap probation breaker, confirmed-good rollback and the forward-migration guard.

const entry = (forwardMigration = false) => ({ previous: 'v1', forwardMigration, options: DEFAULT_PROBATION });

describe('probation tracker', () => {
  it('ignores late faults and successes from an earlier generation of the same package', () => {
    const onTrip = vi.fn();
    const tracker = new PoProbationTracker<string>(onTrip);
    tracker.start('a', { ...entry(), generation: 1 });
    tracker.start('a', { ...entry(), generation: 2, effectiveBuildIdentity: 'v3' });
    tracker.record({ packageName: 'a', generation: 1, kind: 'defect' });
    for (let i = 0; i < DEFAULT_PROBATION.graduateAfter; i++)
      tracker.record({ packageName: 'a', generation: 1, kind: 'success' });
    expect(onTrip).not.toHaveBeenCalled();
    expect(tracker.isWatching('a')).toBe(true);
    tracker.record({ packageName: 'a', generation: 2, kind: 'defect' });
    expect(onTrip).toHaveBeenCalledWith(expect.objectContaining({ generation: 2, effectiveBuildIdentity: 'v3' }));
  });

  it('retains confirmed rollback lineage and the migration barrier until graduation', () => {
    const trips: PoProbationTrip<string>[] = [];
    let now = 0;
    const tracker = new PoProbationTracker<string>(
      (trip) => trips.push(trip),
      () => now,
    );
    tracker.start('a', entry(true));
    tracker.start('a', { ...entry(), previous: 'v2' });
    tracker.record({ packageName: 'a', kind: 'defect' });
    expect(trips[0]).toMatchObject({ previous: 'v1', forwardMigration: true });
    tracker.start('a', entry(true));
    // Without qualifying execution evidence, advancing time must not graduate the watch or drop lineage.
    now = DEFAULT_PROBATION.windowMs;
    tracker.start('a', { ...entry(), previous: 'v2' });
    tracker.record({ packageName: 'a', kind: 'defect' });
    expect(trips[1]).toMatchObject({ previous: 'v1', forwardMigration: true });
    now = 0;
    tracker.start('a', entry(true));
    tracker.record({ packageName: 'a', kind: 'success' });
    now = DEFAULT_PROBATION.windowMs;
    tracker.start('a', { ...entry(), previous: 'v2' });
    tracker.record({ packageName: 'a', kind: 'defect' });
    expect(trips[2]).toMatchObject({ previous: 'v2', forwardMigration: false });
  });

  it('trips on the first defect by default', () => {
    const trips: PoProbationTrip<string>[] = [];
    const tracker = new PoProbationTracker<string>((trip) => trips.push(trip));
    tracker.start('a', entry());
    tracker.record({ packageName: 'a', kind: 'defect' });
    expect(trips.map(({ reason }) => reason)).toEqual(['1 defect(s) during probation']);
    expect(tracker.isWatching('a')).toBe(false);
  });

  it('trips on consecutive failures and on a failure share, and graduates on healthy calls', () => {
    const trips: string[] = [];
    const tracker = new PoProbationTracker<string>((trip) => trips.push(trip.reason));
    tracker.start('a', entry());
    for (let i = 0; i < 3; i += 1) tracker.record({ packageName: 'a', kind: 'failure' });
    expect(trips).toEqual(['3 consecutive failed calls during probation']);
    tracker.start('b', entry());
    for (let i = 0; i < 12; i += 1) tracker.record({ packageName: 'b', kind: i % 3 === 2 ? 'success' : 'failure' });
    expect(trips.at(-1)).toMatch(/calls failed during probation/u);
    tracker.start('c', entry());
    for (let i = 0; i < DEFAULT_PROBATION.graduateAfter; i += 1) tracker.record({ packageName: 'c', kind: 'success' });
    expect(tracker.isWatching('c')).toBe(false);
  });

  it('graduates once a started window passes and never trips with an infinite defect threshold', () => {
    let now = 0;
    const onTrip = vi.fn();
    const tracker = new PoProbationTracker<string>(onTrip, () => now);
    tracker.start('a', entry());
    tracker.record({ packageName: 'a', kind: 'success' });
    now = DEFAULT_PROBATION.windowMs + 1;
    tracker.record({ packageName: 'a', kind: 'defect' });
    tracker.start('b', { ...entry(), options: { ...DEFAULT_PROBATION, defectThreshold: Infinity } });
    tracker.record({ packageName: 'b', kind: 'defect' });
    expect(onTrip).not.toHaveBeenCalled();
  });

  it('does not graduate dormant watches on ticks or size checks alone', () => {
    let now = 0;
    const onTrip = vi.fn();
    const tracker = new PoProbationTracker<string>(onTrip, () => now);
    tracker.start('a', entry());
    now = DEFAULT_PROBATION.windowMs * 10;
    expect(tracker.size).toBe(1);
    expect(tracker.isWatching('a')).toBe(true);
    tracker.record({ packageName: 'a', kind: 'defect' });
    expect(onTrip).toHaveBeenCalledTimes(1);
  });

  it('ignores excluded invocation outcomes without starting probation or tripping', () => {
    let now = 0;
    const onTrip = vi.fn();
    const tracker = new PoProbationTracker<string>(onTrip, () => now);
    tracker.start('a', entry());
    tracker.record({ packageName: 'a', kind: 'cancelled' });
    tracker.record({ packageName: 'a', kind: 'withdrawn' });
    tracker.record({ packageName: 'a', kind: 'admission_refused' });
    now = DEFAULT_PROBATION.windowMs + 1;
    expect(tracker.size).toBe(1);
    expect(tracker.isWatching('a')).toBe(true);
    expect(onTrip).not.toHaveBeenCalled();
  });

  it('isolates watches by incarnation token when numeric generation matches', () => {
    const onTrip = vi.fn();
    const tracker = new PoProbationTracker<string>(onTrip);
    const first = Symbol('inc-1');
    const second = Symbol('inc-2');
    tracker.start('a', { ...entry(), generation: 7, incarnation: second });
    tracker.record({ packageName: 'a', generation: 7, incarnation: first, kind: 'defect' });
    tracker.record({ packageName: 'a', generation: 7, kind: 'defect' });
    expect(onTrip).not.toHaveBeenCalled();
    tracker.record({ packageName: 'a', generation: 7, incarnation: second, kind: 'defect' });
    expect(onTrip).toHaveBeenCalledTimes(1);
  });
});

describe('rollback after a trip', () => {
  const handlers = () => {
    const failures: PoServerPackageFailure[] = [];
    return {
      failures,
      reinstall: vi.fn(async () => undefined),
      quarantine: vi.fn(),
      identity: (recipe: string) => recipe,
      report: (failure: PoServerPackageFailure) => void failures.push(failure),
      notice: vi.fn(),
    };
  };
  const trip = (forwardMigration = false): PoProbationTrip<string> => ({
    ...entry(forwardMigration),
    packageName: 'a',
    reason: '1 defect(s) during probation',
  });

  it('restores the confirmed recipe, quarantines the faulty build and reports stage runtime', async () => {
    const h = handlers();
    await rollbackAfterTrip(trip(), h);
    expect(h.reinstall).toHaveBeenCalledWith('v1');
    expect(h.quarantine).toHaveBeenCalledWith('a');
    expect(h.failures).toEqual([
      {
        packageName: 'a',
        reason: '1 defect(s) during probation',
        previous: 'restored',
        stage: 'runtime',
        rolledBackTo: 'v1',
      },
    ]);
  });

  it('refuses rollback after a forward migration and escalates with previous lost', async () => {
    const h = handlers();
    await rollbackAfterTrip(trip(true), h);
    expect(h.reinstall).not.toHaveBeenCalled();
    expect(h.failures[0]).toMatchObject({ previous: 'lost', stage: 'rollback' });
  });

  it('reports a failed rollback as lost', async () => {
    const h = handlers();
    h.reinstall.mockRejectedValueOnce(new Error('v1 no longer mounts'));
    await rollbackAfterTrip(trip(), h);
    expect(h.failures[0]).toMatchObject({ previous: 'lost', stage: 'rollback', rollbackReason: 'v1 no longer mounts' });
  });
});
