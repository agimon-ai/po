import { expect, it } from 'vitest';

import {
  groupCamps,
  placeWorld,
  restoreSites,
  siteWorldPosition,
} from '../../src/extensions/(frontend)/template/_domain/world';

it('keeps 100 sessions reachable across workspaces with matching labels', () => {
  const sessions = Array.from({ length: 100 }, (_, i) => ({
    id: String(i),
    name: 'Session',
    campName: 'Camp',
    campId: i < 91 ? 'a' : i < 99 ? 'b' : null,
  }));
  const camps = groupCamps(sessions);
  expect(camps.map((c) => c.clearings.length)).toEqual([4, 1, 1]);
  expect(camps.flatMap((c) => c.clearings.flat())).toEqual(sessions);
  for (const camp of camps)
    for (const group of camp.clearings) {
      expect(group.length).toBeLessThanOrEqual(30);
      expect(group.every((s) => s.campId === camp.id)).toBe(true);
    }
});

it('holds coordinates through a partial reconnect, changed order and new arrivals', () => {
  const sessions = Array.from({ length: 100 }, (_, i) => ({
    id: String(i),
    name: 'Private title',
    campId: String(i % 7),
    campName: 'Private workspace',
  }));
  const first = placeWorld(sessions.slice(0, 30));
  const saved = JSON.stringify(first.sites);
  expect(saved).not.toContain('Private');
  const partial = placeWorld(sessions.slice(1, 23).reverse(), restoreSites(JSON.parse(saved)));
  expect(partial.locations.has('0')).toBe(false);
  const full = placeWorld([...sessions].reverse(), partial.sites);
  for (const [id, point] of first.locations)
    expect(full.locations.get(id)).toMatchObject({ site: point.site, x: point.x, z: point.z, slot: point.slot });
  for (const [id, point] of first.locations)
    expect(full.locations.get(id)?.model.seats[point.slot]).toEqual(point.model.seats[point.slot]);
  expect(new Set([...full.locations.values()].map((p) => [p.x, p.z, p.slot].join(':'))).size).toBe(100);
  expect(first.sites).toEqual(JSON.parse(saved));
  expect(restoreSites([first.sites[0], first.sites[0]])).toEqual([]);
});

it('rehydrates individual props across reconnects, growth and corrupt siblings', () => {
  const sessions = Array.from({ length: 30 }, (_, i) => ({
    id: String(i),
    name: 'Session',
    campId: 'valley',
    campName: 'Valley',
  }));
  const first = placeWorld(sessions.slice(0, 1));
  const original = first.sites[0].scenery!;
  const saved = JSON.parse(JSON.stringify(first.sites));
  saved[0].scenery['tent:0'].tone = 0.95;
  saved[0].scenery['gear:0'].height = -42;
  const restored = placeWorld(sessions, restoreSites(saved));
  const model = restored.locations.get('0')!.model;
  expect(model.tents[0].props).toEqual({ ...original['tent:0'], tone: 0.95 });
  expect(model.gear[0].props).toEqual(original['gear:0']);
  expect(placeWorld(sessions, restored.sites, restored.models).locations.get('0')!.model).toBe(model);
  delete saved[0].scenery;
  expect(placeWorld(sessions.slice(0, 1), restoreSites(saved)).sites).toEqual(first.sites);
});

it('places multi-workspace camps in an organic non-cross constellation with deterministic jitter', () => {
  expect(siteWorldPosition(0, 0)).toEqual({ x: 0, z: 0 });
  const workspaces = ['ws-a', 'ws-b', 'ws-c', 'ws-d', 'ws-e', 'ws-f'].map((id, i) => ({
    id: `s-${i}`,
    name: `Session ${i}`,
    campId: id,
    campName: id,
  }));
  const placed = placeWorld(workspaces);
  const coords = workspaces.map((w) => placed.locations.get(w.id)!);
  // Origin stays anchored at (0, 0), remote camps spread across diagonals with non-grid coordinates.
  expect({ x: coords[0].x, z: coords[0].z }).toEqual({ x: 0, z: 0 });
  const xs = new Set(coords.map((c) => Math.round(c.x)));
  const zs = new Set(coords.map((c) => Math.round(c.z)));
  expect(xs.size).toBeGreaterThanOrEqual(5);
  expect(zs.size).toBeGreaterThanOrEqual(5);
  // Deterministic across repeat calls.
  const again = placeWorld(workspaces);
  for (const w of workspaces) {
    expect(again.locations.get(w.id)).toMatchObject({
      x: placed.locations.get(w.id)!.x,
      z: placed.locations.get(w.id)!.z,
    });
  }
});
