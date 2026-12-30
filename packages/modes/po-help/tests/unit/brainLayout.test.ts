import { expect, it } from 'vitest';

import {
  brainNeighborhood,
  brainPhysicsStep,
  brainSeed,
  brainSettle,
  MAX_BRAIN_SIMULATION_NODES,
} from '../../src/extensions/workspaces/sessions/(frontend)/fill/_components/brainLayout';

const links: Parameters<typeof brainPhysicsStep>[1] = [
  { source: 'a', target: 'b', kinds: ['consumes'] },
  { source: 'c', target: 'b', kinds: ['consumes'] },
];

it('settles deterministically without mutating input, pulling linked nodes together', () => {
  const seed = brainSeed(['a', 'b', 'c', 'd']);
  const original = structuredClone(seed);
  const settled = brainSettle(seed, links);
  expect(settled).toEqual(brainSettle(seed, links));
  expect(seed).toEqual(original);
  const at = (id: string) => settled.find((p) => p.id === id)!;
  const distance = (x: string, y: string) => Math.hypot(at(x).x - at(y).x, at(x).y - at(y).y);
  expect(distance('a', 'b')).toBeLessThan(distance('a', 'd'));
  expect(settled.every((p) => [p.x, p.y, p.vx, p.vy].every(Number.isFinite))).toBe(true);
});

it('separates coincident nodes, ignores unknown link ends and bounds elapsed work', () => {
  const points = [
    { id: 'a', x: 0, y: 0, vx: 0, vy: 0 },
    { id: 'b', x: 0, y: 0, vx: 0, vy: 0 },
  ];
  const free = brainPhysicsStep(points, [], 32);
  expect(free[0]!.x).not.toBe(free[1]!.x);
  expect(brainPhysicsStep(points, [{ source: 'a', target: 'missing', kinds: [] }], 32)).toEqual(free);
  expect(brainPhysicsStep(points, [], 10_000)).toEqual(free);
  expect(() =>
    brainPhysicsStep(brainSeed(Array.from({ length: MAX_BRAIN_SIMULATION_NODES + 1 }, String)), [], 16),
  ).toThrow('node limit');
});

it('lists direct neighbours only', () => {
  expect([...brainNeighborhood('a', links)]).toEqual(['a', 'b']);
  expect([...brainNeighborhood('b', links)]).toEqual(['b', 'a', 'c']);
});
