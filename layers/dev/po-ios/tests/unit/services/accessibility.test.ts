import { describe, expect, it } from 'vitest';

import { isIosError } from '../../../src/dataTypes/iosErrors';
import {
  center,
  elementFingerprint,
  matchElements,
  resolveTarget,
  toSnapshot,
} from '../../../src/services/accessibility';
import type { HelperObservation } from '../../../src/services/simHelper/type';

const frame = (y: number) => ({ x: 10, y, width: 100, height: 40 });

const OBSERVATION: HelperObservation = {
  screen: { width: 390, height: 844 },
  truncated: false,
  elements: [
    { path: '0.0', role: 'Button', label: 'Buy now', id: 'buy', frame: frame(100) },
    { path: '0.1', role: 'Button', label: 'Buy later', frame: frame(150) },
    { path: '0.2', role: 'StaticText', label: 'Total', value: '$5', frame: frame(200) },
  ],
};

function thrown(work: () => unknown): unknown {
  try {
    work();
  } catch (error) {
    return error;
  }
  throw new Error('expected a throw');
}

describe('accessibility snapshots', () => {
  it('adds refs from path and fingerprint, and a snapshot id that tracks changes', () => {
    const snap = toSnapshot(OBSERVATION);
    expect(snap.elements[0]).toMatchObject({
      ref: `0.0#${elementFingerprint({ role: 'Button', label: 'Buy now', id: 'buy' })}`,
    });
    expect(snap.elements[0]).not.toHaveProperty('path');
    expect(snap.elements[0]!.ref).toMatch(/^0\.0#[0-9a-f]{4}$/u);
    expect(toSnapshot(OBSERVATION).snapshotId).toBe(snap.snapshotId);
    const moved = { ...OBSERVATION, elements: [{ ...OBSERVATION.elements[0]!, frame: frame(101) }] };
    expect(toSnapshot(moved).snapshotId).not.toBe(snap.snapshotId);
  });

  it('matches labels literally and case-insensitively, roles and ids exactly', () => {
    const { elements } = toSnapshot(OBSERVATION);
    expect(matchElements(elements, { label: 'BUY' }).map((element) => element.label)).toEqual(['Buy now', 'Buy later']);
    expect(matchElements(elements, { label: '.*' })).toEqual([]);
    expect(matchElements(elements, { role: 'statictext' })).toHaveLength(1);
    expect(matchElements(elements, { id: 'buy' })).toHaveLength(1);
    expect(center(frame(100))).toEqual({ x: 60, y: 120 });
  });

  it('resolves refs, follows a moved element, and refuses stale ones', () => {
    const snap = toSnapshot(OBSERVATION);
    const ref = snap.elements[0]!.ref;
    expect(resolveTarget(snap, { ref })).toBe(snap.elements[0]);
    const shifted = toSnapshot({ ...OBSERVATION, elements: [{ ...OBSERVATION.elements[0]!, path: '0.5' }] });
    expect(resolveTarget(shifted, { ref }).label).toBe('Buy now');
    const gone = toSnapshot({ ...OBSERVATION, elements: [OBSERVATION.elements[2]!] });
    expect(
      isIosError(
        thrown(() => resolveTarget(gone, { ref })),
        'IOS_ELEMENT_STALE',
      ),
    ).toBe(true);
    expect(
      isIosError(
        thrown(() => resolveTarget(gone, { ref: 'nohash' })),
        'IOS_ELEMENT_STALE',
      ),
    ).toBe(true);
  });

  it('resolves queries, with nth hints when ambiguous', () => {
    const snap = toSnapshot(OBSERVATION);
    expect(resolveTarget(snap, { label: 'total' }).value).toBe('$5');
    const ambiguous = thrown(() => resolveTarget(snap, { label: 'buy' }));
    expect(isIosError(ambiguous, 'IOS_AMBIGUOUS')).toBe(true);
    expect((ambiguous as Error).message).toMatch(/nth 0: Button "Buy now" #buy.*nth 1: Button "Buy later"/u);
    expect(resolveTarget(snap, { label: 'buy', nth: 1 }).label).toBe('Buy later');
    expect(
      isIosError(
        thrown(() => resolveTarget(snap, { label: 'buy', nth: 5 })),
        'IOS_NO_MATCH',
      ),
    ).toBe(true);
    expect(
      isIosError(
        thrown(() => resolveTarget(snap, { label: 'missing' })),
        'IOS_NO_MATCH',
      ),
    ).toBe(true);
  });
});
