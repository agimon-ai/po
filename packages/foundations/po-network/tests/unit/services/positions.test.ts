import type { PoPosition } from '@agimon-ai/po-core/hubChannel';
import { describe, expect, it } from 'vitest';

import { positionChartFault, walkPositions } from '../../../src/services/positions';
import type { PositionChart, PositionWorkspace } from '../../../src/services/positions/type';

const position = (id: string, over: Partial<PoPosition> = {}): PoPosition => ({
  id,
  title: id,
  workspaceId: 'repo',
  role: 'member',
  holderSessionId: `s-${id}`,
  tenure: 1,
  tenureOpen: true,
  revision: 1,
  ...over,
});
const workspace = (id: string, over: Partial<PositionWorkspace> = {}): PositionWorkspace => ({
  id,
  home: false,
  available: true,
  ...over,
});
const chart = (
  positions: readonly PoPosition[],
  workspaces: readonly PositionWorkspace[] = [workspace('repo')],
  state: PositionChart['sessionState'] = () => 'live',
): PositionChart => ({ positions, workspaces, sessionState: state });
const reached = (value: PositionChart, id: string) => walkPositions(value, id).steps.map((step) => step.sessionId);

describe('walkPositions', () => {
  it.each([2, 4, 5, 8])('reaches every supervisor in a %i-layer chart across repositories', (layers) => {
    const positions = Array.from({ length: layers }, (_, index) =>
      position(`p${index}`, { workspaceId: `repo${index}`, ...(index ? { reportsTo: `p${index - 1}` } : {}) }),
    );
    const value = chart(
      positions,
      positions.map(({ workspaceId }) => workspace(workspaceId)),
    );
    const above = Array.from({ length: layers - 1 }, (_, index) => `s-p${layers - 2 - index}`);
    expect(reached(value, `p${layers - 1}`)).toEqual(above);
    expect(positionChartFault(value)).toBeUndefined();
  });

  it('follows the workspace structure without an explicit line: lead, reportsTo, Home, then the owner', () => {
    const value = chart(
      [position('worker'), position('lead', { role: 'lead' })],
      [
        workspace('repo', { reportsTo: { workspaceId: 'platform', suspended: false }, coordinatorSessionId: 'unused' }),
        workspace('platform', { coordinatorSessionId: 'platform-coordinator' }),
        workspace('home', { home: true, coordinatorSessionId: 'home-coordinator' }),
      ],
    );
    const route = walkPositions(value, 'worker');
    expect(route).toMatchObject({ endedBy: 'top', skipped: [] });
    expect(route.steps.map((step) => step.sessionId)).toEqual(['s-lead', 'platform-coordinator', 'home-coordinator']);
    expect(route.steps[1]).not.toHaveProperty('positionId');
  });

  it('follows an explicit line and never asks a different coordinator of the workspace', () => {
    const value = chart(
      [position('worker', { reportsTo: 'director' }), position('director', { workspaceId: 'sales' })],
      [workspace('repo', { coordinatorSessionId: 'repo-coordinator' }), workspace('sales', { home: true })],
    );
    expect(reached(value, 'worker')).toEqual(['s-director']);
    // The coordinator is the one asked only when the position has no line of its own.
    const plain = chart([position('worker')], [workspace('repo', { coordinatorSessionId: 'repo-coordinator' })]);
    expect(reached(plain, 'worker')).toEqual(['repo-coordinator']);
  });

  it('skips and records a vacant seat, but keeps a dormant one', () => {
    const value = chart(
      [
        position('worker', { reportsTo: 'empty' }),
        position('empty', { reportsTo: 'untrusted', holderSessionId: undefined }),
        position('untrusted', { reportsTo: 'gone', tenureOpen: false }),
        position('gone', { reportsTo: 'asleep' }),
        position('asleep'),
      ],
      [workspace('repo', { home: true })],
      (id) => (id === 's-gone' ? undefined : id === 's-asleep' ? 'dormant' : 'live'),
    );
    const route = walkPositions(value, 'worker');
    expect(route.steps).toEqual([
      { workspaceId: 'repo', positionId: 'asleep', sessionId: 's-asleep', tenure: 1, state: 'dormant' },
    ]);
    expect(route.skipped.map((skip) => [skip.positionId, skip.reason])).toEqual([
      ['empty', 'vacant'],
      ['untrusted', 'vacant'],
      ['gone', 'vacant'],
      [undefined, 'vacant'],
    ]);
  });

  it('never makes an assistant its own supervisor through the coordinator seat', () => {
    const value = chart([position('worker')], [workspace('repo', { coordinatorSessionId: 's-worker' })]);
    expect(walkPositions(value, 'worker')).toEqual({
      steps: [],
      skipped: [{ workspaceId: 'repo', reason: 'self' }],
      endedBy: 'top',
    });
  });

  it('goes to the owner on a suspended line, a missing supervisor or an unavailable workspace', () => {
    const boss = position('boss');
    expect(walkPositions(chart([position('a', { reportsTo: 'boss', lineSuspended: true }), boss]), 'a')).toMatchObject({
      steps: [],
      endedBy: 'suspended',
    });
    expect(walkPositions(chart([position('a', { reportsTo: 'lost' })]), 'a').endedBy).toBe('unavailable');
    expect(walkPositions(chart([]), 'a').endedBy).toBe('unavailable');
    expect(walkPositions(chart([position('a')], [workspace('repo', { available: false })]), 'a').endedBy).toBe(
      'unavailable',
    );
    const lead = position('a', { role: 'lead' });
    const under = (suspended: boolean) => [
      workspace('repo', { reportsTo: { workspaceId: 'up', suspended } }),
      workspace('up', { available: false }),
    ];
    expect(walkPositions(chart([lead], under(true)), 'a').endedBy).toBe('suspended');
    expect(walkPositions(chart([lead], under(false)), 'a').endedBy).toBe('unavailable');
  });

  it('stops on a repeat instead of walking forever', () => {
    const value = chart([position('a', { reportsTo: 'b' }), position('b', { reportsTo: 'a' })]);
    expect(walkPositions(value, 'a')).toMatchObject({ endedBy: 'cycle' });
  });
});

describe('positionChartFault', () => {
  it('refuses direct, long, structural and suspended loops', () => {
    expect(positionChartFault(chart([position('a', { reportsTo: 'a' })]))).toMatchObject({ kind: 'cycle' });
    const ring = ['a', 'b', 'c'].map((id, index, all) => position(id, { reportsTo: all[(index + 1) % all.length]! }));
    expect(positionChartFault(chart(ring))).toMatchObject({ kind: 'cycle' });
    // The lead reports to a member who falls back to that same lead.
    const structural = [position('lead', { role: 'lead', reportsTo: 'member' }), position('member')];
    expect(positionChartFault(chart(structural))).toMatchObject({ kind: 'cycle' });
    const paused = ring.map((entry) => ({ ...entry, lineSuspended: true }));
    expect(positionChartFault(chart(paused))).toMatchObject({ kind: 'cycle' });
  });

  it('refuses two leads, a shared holder and an unknown supervisor', () => {
    expect(positionChartFault(chart([position('a', { role: 'lead' }), position('b', { role: 'lead' })]))).toEqual({
      kind: 'two-leads',
      workspaceId: 'repo',
    });
    expect(positionChartFault(chart([position('a'), position('b', { holderSessionId: 's-a' })]))).toEqual({
      kind: 'holder-taken',
      sessionId: 's-a',
    });
    expect(positionChartFault(chart([position('a', { reportsTo: 'lost' })]))).toEqual({
      kind: 'unknown-supervisor',
      positionId: 'a',
    });
  });
});
