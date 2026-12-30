import { describe, it, expect } from 'vitest';

import { actorName, campCast } from '../../src/extensions/(frontend)/template/_scene/roomArt';
import { campMesh } from '../../src/extensions/(frontend)/template/_views/campMesh';
import { crewMesh } from '../../src/extensions/(frontend)/template/_views/crewMesh';
import { roomGeometry, travelRoom } from '../../src/extensions/(frontend)/template/_views/studioScene';

const actors = ['Po', 'Mira', 'Tuck', 'Pip', 'Moth'];
const camera = { angle: 0, zoom: 1 };

describe('Outback renderer', () => {
  it('renders the full cast for eight unprofiled sessions with repeated titles', () => {
    const sessions = Array.from({ length: 8 }, (_, i) => ({ id: String(i), name: 'In-process Smoke' }));
    const cast = campCast(sessions);
    expect([...cast.values()]).toEqual([...actors, 'Po', 'Mira', 'Tuck']);
    const mixed = campCast([...sessions, { id: 'owl', name: 'Smoke', profile: { name: 'personal-po' } }]);
    expect(mixed.get('owl')).toBe('Moth');
  });
  it('retargets from the current projection without jumping or retaining the old recipient', () => {
    const pose = (slot: number | null) => roomGeometry(390, 844, camera, slot, actors, false);
    const start = pose(null);
    const po = pose(0);
    const halfway = travelRoom(start, po, 0.5);
    expect(halfway.hits[0]?.x).toBeCloseTo(147);
    expect(halfway.scale).toBeCloseTo(91);
    const mira = pose(1);
    const switched = travelRoom(halfway, mira, 0);
    expect(switched.hits).toEqual(halfway.hits);
    expect(switched.focus).toBe(1);
    expect(travelRoom(switched, mira, 1)).toBe(mira);
    expect(travelRoom(mira, start, 1)).toBe(start);
  });
  it('moves only the selected mouth while the focused session streams', () => {
    const { crew } = roomGeometry(390, 844, camera, null, actors, false);
    expect(crewMesh(crew, 0, null, 1, false, true)).toEqual(crewMesh(crew, 0, null, 1));
    for (const slot of actors.keys()) {
      const still = crewMesh(crew, 0, slot, 1);
      const talking = crewMesh(crew, 0, slot, 1, false, true);
      expect(talking).not.toEqual(still);
      expect(crewMesh(crew, 0, slot, 1, false, false)).toEqual(still);
    }
  });
  it('projects approved desktop and phone labels, including close-ups', () => {
    const desktop = roomGeometry(1440, 900, camera, null, actors, false);
    const phone = roomGeometry(390, 844, camera, null, actors, false);
    expect(desktop.hits[0]?.x).toBeCloseTo(486.8);
    expect(desktop.hits[0]?.labelY).toBeCloseTo(566.4);
    expect(phone.hits[0]).toMatchObject({ x: 99, labelY: 488 });
    expect(roomGeometry(390, 844, camera, 0, actors, true).hits[0]).toMatchObject({
      x: expect.closeTo(195),
      labelY: expect.closeTo(392),
    });
    expect(roomGeometry(1440, 900, camera, 0, actors, true).hits[0]).toMatchObject({
      x: expect.closeTo(940),
      labelY: 622,
    });
  });
  it('rotates and scales hit regions with the scene while keeping empty slots clear', () => {
    const scene = roomGeometry(1440, 900, { angle: Math.PI / 2, zoom: 1.5 }, null, [null, 'Mira'], false);
    expect(scene.hits[0]).toBeNull();
    expect(scene.hits[1]?.x).toBeCloseTo(720 - 132 * 2.1);
    expect(scene.hits[1]?.labelY).toBeCloseTo(474 + 66 * 2.8);
    expect(scene.hits[1]?.size).toBeCloseTo(132 * 2.02);
  });
  it('uses the profile rather than the station or session label', () => {
    for (const [alias, expected] of [
      ['po', 'Po'],
      ['sales-po', 'Mira'],
      ['dev-po', 'Tuck'],
      ['marketing-po', 'Pip'],
      ['personal-po', 'Moth'],
      ['guest', 'portrait'],
    ]) {
      expect(actorName({ name: 'Moth', profile: { name: alias } })).toBe(expected);
    }
  });
  it('builds deterministic finite triangles and independent instanced animations', () => {
    const terrain = campMesh();
    expect(terrain.length % 18).toBe(0);
    expect(terrain.every(Number.isFinite)).toBe(true);
    const counts = actors.map((name) => {
      const actor = { name, x: 0, z: 0 };
      const mesh = crewMesh([actor], 0, null, 1.4, true);
      expect(mesh.length % 11).toBe(0);
      expect(mesh.every(Number.isFinite)).toBe(true);
      const selected = crewMesh([actor], 0, 0, 1.4, true);
      expect(selected[3]).toBeGreaterThan(mesh[3]);
      expect(selected[5]).toBeGreaterThan(mesh[5]);
      expect(selected[7]).toBeGreaterThan(selected[6]);
      expect(selected[7]).toBeGreaterThan(selected[8]);
      expect(mesh).toEqual(crewMesh([actor], 0, null, 1.4, true));
      expect(mesh).not.toEqual(crewMesh([actor], 0, null, 4.25, true));
      expect(crewMesh([actor, actor], 0, null, 1.4, true)).toHaveLength(2 * mesh.length);
      return mesh.length / 11;
    });
    expect(counts).toEqual([66, 47, 46, 56, 74]);
    expect(crewMesh([{ name: 'portrait', x: 0, z: 0 }], 0, null, 0, true)).toHaveLength(0);
  });
});
