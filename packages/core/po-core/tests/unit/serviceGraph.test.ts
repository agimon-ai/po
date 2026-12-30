import { describe, expect, it } from 'vitest';

import { PluginCycleError } from '../../src/dataTypes/effectErrors';
import { affectedBy, findServiceCycle, reconcileOrder, remountedBy } from '../../src/server/serviceGraph';

// Step 6: the live inject/follow DAG on effect Graph.

const chain = [
  { name: 'c', provides: ['C'], injects: ['B'] },
  { name: 'b', provides: ['B'], injects: ['A'] },
  { name: 'f', provides: [], injects: [], follows: ['A'] },
  { name: 'a', provides: ['A'], injects: [] },
  { name: 'd', provides: ['D'], injects: [] },
];

describe('service graph', () => {
  it('orders providers before the packages that inject them', () => {
    const order = reconcileOrder(chain);
    expect(order.indexOf('a')).toBeLessThan(order.indexOf('b'));
    expect(order.indexOf('b')).toBeLessThan(order.indexOf('c'));
    expect([...order].sort()).toEqual(['a', 'b', 'c', 'd', 'f']);
  });

  it('reports a live inject cycle instead of ordering it', () => {
    const cyclic = [
      { name: 'x', provides: ['X'], injects: ['Y'] },
      { name: 'y', provides: ['Y'], injects: ['X'] },
    ];
    expect(findServiceCycle(cyclic)).toHaveLength(2);
    expect(() => reconcileOrder(cyclic)).toThrow(PluginCycleError);
    expect(findServiceCycle(chain)).toBeUndefined();
  });

  it('remounts inject consumers transitively and leaves followers and unrelated packages alone', () => {
    expect(remountedBy(chain, new Set(['A']))).toEqual(new Set(['b', 'c']));
  });

  it('counts followers in the blast radius without remounting them', () => {
    expect(affectedBy(chain, new Set(['A']))).toEqual(new Set(['b', 'c', 'f']));
    expect(affectedBy(chain, new Set(['D']))).toEqual(new Set());
  });
});
