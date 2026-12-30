import { describe, expect, it } from 'vitest';

import { PluginCycleError } from '../../src/dataTypes/effectErrors';
import { GENERATION_SERVICES } from '../../src/server/serverScopeSupport';
import { affectedBy, planServiceGraph, reconcileOrder, remountedBy } from '../../src/server/serviceGraph';

const node = (name: string, injects: string[] = [], follows: string[] = []) => ({
  name,
  provides: [name],
  injects,
  follows,
});

describe('portable live service planning', () => {
  it('isolates overlapping cycles and their dependents without stalling healthy branches', () => {
    const nodes = [
      node('a', ['b']),
      node('b', ['a', 'c']),
      node('c', ['b']),
      node('blocked', ['c']),
      node('reader', ['healthy']),
      node('healthy'),
    ];
    const { order, cycles } = planServiceGraph(nodes);
    expect(order).toEqual(['healthy', 'reader']);
    expect(cycles).toHaveLength(1);
    expect(cycles[0]).toHaveLength(2);
    expect(cycles[0]).toContain('b');
    expect(() => reconcileOrder(nodes)).toThrow(PluginCycleError);
  });

  it('keeps inherited and withdrawn reads reachable but stops propagation at followers', () => {
    const nodes = [
      node('reader', ['external']),
      node('listener', [], ['reader']),
      node('downstream', ['listener']),
      node('both', ['reader'], ['reader']),
    ];
    const changed = new Set(['external']);
    expect(reconcileOrder(nodes)).toContain('reader');
    expect(remountedBy(nodes, changed)).toEqual(new Set(['reader', 'both']));
    expect(affectedBy(nodes, changed)).toEqual(new Set(['reader', 'both', 'listener']));
  });

  it('excludes generation-local and self reads, keeping package names distinct from contracts', () => {
    const nodes = [
      node('self', ['self', ...GENERATION_SERVICES]),
      { name: 'external', provides: [], injects: ['self'] },
      node('reader', ['external']),
    ];
    expect(reconcileOrder(nodes)).toEqual(['self', 'reader', 'external']);
    expect(remountedBy(nodes, new Set(['self', ...GENERATION_SERVICES]))).toEqual(new Set(['external']));
  });
});
