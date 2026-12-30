import { expect, it } from 'vitest';

import {
  isSignatureCamp,
  planCamp,
  tile,
  intersects,
} from '../../src/extensions/(frontend)/template/_domain/campPlacement';
import { bushland } from '../../src/extensions/(frontend)/template/_views/campMesh';
import { worldEffects } from '../../src/extensions/(frontend)/template/_views/crewMesh';
import {
  campFestoonsFor,
  clearing,
  outbackGeography,
  sampleTrailPoint,
  worldBridgesMesh,
} from '../../src/extensions/(frontend)/template/_views/JourneySceneArt';

it('seeds each site independently without moving its props when revisited', () => {
  const first = planCamp('home:0');
  expect(planCamp('home:1')).not.toEqual(first);
  expect(planCamp('home:0')).toEqual(first);
});

it('keeps optional scenery clear of each other, actors, structures and neighbouring tiles', () => {
  for (let i = 0; i < 100; i++) {
    const layout = planCamp('workspace:' + i, false, 1 + (i % 30));
    expect(layout.trees.length).toBeLessThanOrEqual(2);
    expect(layout.gear.length).toBeGreaterThan(0);
    const anchors = [...layout.bushes, ...layout.rocks];
    expect(anchors.length).toBeLessThanOrEqual(5);
    for (const plant of [...layout.scrub, ...layout.grass, ...layout.flowers]) {
      expect(anchors.some((a) => Math.hypot(plant.x - a.x, plant.z - a.z) < 2.86)).toBe(true);
    }
    expect([1, 2]).toContain(layout.tents.length);
    expect(layout.logs.length).toBeGreaterThan(0);
    const occupied = [layout.fire, ...layout.seats];
    layout.seats.forEach((seat, index) => {
      for (const other of layout.seats.slice(0, index))
        if (Math.hypot(seat.x - other.x, seat.z - other.z) < 3.24) throw Error('Session overlap');
    });
    for (const site of [
      ...layout.tents,
      ...layout.logs,
      ...layout.rocks,
      ...layout.trees,
      ...layout.gear,
      ...layout.bushes,
      ...layout.scrub,
      ...layout.flowers,
      ...layout.grass,
    ]) {
      if (
        Math.abs(site.x) + site.w >= tile.x / 2 ||
        Math.abs(site.z) + site.d >= tile.z / 2 ||
        occupied.some((other) => intersects(site, other))
      )
        throw new Error(JSON.stringify({ i, site }));
      occupied.push(site);
    }
  }
});

it('varies shelter silhouettes, grove sizes and camp inventories independently of population', () => {
  const camps = Array.from({ length: 96 }, (_, i) => planCamp('camp:' + i, false, 7));
  expect(new Set(camps.map((c) => c.tents.length))).toEqual(new Set([1, 2]));
  expect(new Set(camps.map((c) => c.trees.length))).toEqual(new Set([0, 1, 2]));
  expect(new Set(camps.flatMap((c) => c.tents.map((t) => Math.floor(t.props.form * 3)))).size).toBe(3);
  expect(new Set(camps.map((c) => c.logs.length)).size).toBeGreaterThan(1);
});

it('rebuilds the same mesh from saved props without consulting the renderer cache key', () => {
  const layout = planCamp('river');
  const saved = JSON.parse(JSON.stringify(layout.scenery));
  const copy = planCamp('river', false, 7, saved);
  const vertices = clearing('before', layout);
  const restored = clearing('after', copy);
  expect(vertices.length).toBe(restored.length);
  expect(vertices.every((n, i) => restored[i] === n)).toBe(true);
  saved['tent:0'].form = layout.tents[0].props.form < 0.34 ? 0.8 : 0.1;
  const changed = planCamp('river', false, 7, saved);
  expect(clearing('after', changed).length).not.toBe(restored.length);
  expect(changed.gear).toEqual(layout.gear);
});

it('contains the complete rendered geometry in its site', () => {
  for (const seed of ['a', 'b', 'c']) {
    const mesh = clearing(seed);
    for (let i = 0; i < mesh.length; i += 6) {
      if (Math.abs(mesh[i]) > tile.x / 2 || Math.abs(mesh[i + 2]) > tile.z / 2) throw new Error('Mesh exceeds tile');
    }
  }
});

it('leaves open stretches between isolated landmarks and occasional small clusters', () => {
  const counts = [];
  for (let i = 0; i < 200; i++) {
    const key = 'bush:1:' + (i - 100);
    const wild = planCamp(key, true);
    expect(wild.gear).toHaveLength(0);
    expect(wild.trees).toHaveLength(0);
    const details = [...wild.rocks, ...wild.bushes, ...wild.scrub];
    counts.push(details.length);
    expect(details.length).toBeLessThanOrEqual(3);
    expect(bushland(key).length === 0).toBe(details.length === 0);
    details.forEach((site, j) => {
      expect(details.slice(0, j).some((other) => intersects(site, other))).toBe(false);
      expect(Math.abs(site.x) - site.w).toBeGreaterThan(0.57);
      expect(Math.abs(site.z) - site.d).toBeGreaterThan(0.57);
    });
  }
  expect(counts.filter((n) => n === 0).length).toBeGreaterThan(80);
  expect(counts.filter((n) => n === 1).length).toBeGreaterThan(30);
  expect(counts.some((n) => n > 1)).toBe(true);
  expect(counts.join('')).toContain('000');
});

it('adds sessions outward without reseating earlier arrivals', () => {
  const camp = planCamp('river', false, 30);
  expect(camp.seats).toHaveLength(30);
  for (const n of [1, 6, 7, 8, 17, 20, 28]) expect(planCamp('river', false, n).seats).toEqual(camp.seats.slice(0, n));
  expect(planCamp('valley', false, 30).seats).not.toEqual(camp.seats);
});

it('reserves the flagship sanctuary layout for the origin clearing and anchors remote festoons to real tents', () => {
  expect(isSignatureCamp('default', 4.6)).toBe(true);
  expect(isSignatureCamp('["ws-a",0,0]', 4.6)).toBe(true);
  expect(isSignatureCamp('["ws-b",1,-1]', 4.6)).toBe(false);
  expect(isSignatureCamp('["ws-a",0,0]', 8.2)).toBe(false);

  // Remote 1-tent camps emit zero floating festoons; 2-tent camps span directly between their tents.
  let sawSingle = false;
  let sawPaired = false;
  for (let i = 0; i < 40; i++) {
    const model = planCamp(`["remote-${i}",${i + 1},1]`, false, 4);
    const spans = campFestoonsFor(model);
    if (model.tents.length === 1) {
      sawSingle = true;
      expect(spans).toHaveLength(0);
    } else if (model.tents.length === 2) {
      sawPaired = true;
      expect(spans).toHaveLength(1);
      expect(spans[0].a[0]).toBeCloseTo(model.tents[0].x);
      expect(spans[0].b[0]).toBeCloseTo(model.tents[1].x);
    }
  }
  expect(sawSingle && sawPaired).toBe(true);

  // Macro Outback geography yields varied regions across the infinite world.
  const regions = new Set<string>();
  for (let x = -120; x <= 120; x += 30) {
    for (let z = -120; z <= 120; z += 30) {
      regions.add(outbackGeography(x, z).region);
    }
  }
  expect(regions.size).toBeGreaterThanOrEqual(3);
});

it('builds arched river footbridges where bush trails cross water and emits valid world atmosphere instances', () => {
  const start = sampleTrailPoint(0, 0, -40, 20, 0);
  const end = sampleTrailPoint(0, 0, -40, 20, 1);
  expect(start.x).toBeCloseTo(0);
  expect(start.z).toBeCloseTo(0);
  expect(end.x).toBeCloseTo(-40);
  expect(end.z).toBeCloseTo(20);

  // A trail spanning across the main river channel generates valid triangle-aligned timber bridge geometry.
  const bridges = worldBridgesMesh([[0, 0, -40, 20]]);
  expect(bridges.length).toBeGreaterThan(0);
  expect(bridges.length % 18).toBe(0);

  // World-space campfire smoke, attention lanterns, and cockatoo flocks pack cleanly into 11-float instance tuples.
  const fx = worldEffects(2.4, [{ x: 0, z: 0, active: 4, attention: 1 }], 0.9, true);
  expect(fx.length).toBeGreaterThan(0);
  expect(fx.length % 11).toBe(0);
});
