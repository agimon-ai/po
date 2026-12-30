import { describe, expect, it } from 'vitest';

import { placeWorld } from '../../src/extensions/(frontend)/template/_domain/world';
import { crewMesh } from '../../src/extensions/(frontend)/template/_views/crewMesh';
import { bounds } from '../../src/extensions/(frontend)/template/_views/Journey.fixture';
import { clearing } from '../../src/extensions/(frontend)/template/_views/JourneySceneArt.fixture';
import { posedCrew } from '../../src/extensions/(frontend)/template/_views/JourneySceneRenderer.fixture';
import { frame, glide, seat } from '../../src/extensions/(frontend)/template/_views/JourneySceneTravel.fixture';

const sessions = Array.from({ length: 100 }, (_, i) => ({
  id: String(i),
  profile: ['po', 'mira', 'tuck', 'moth', 'pip', 'custom'][i] ?? '',
  assistant: 'Duplicate',
  title: 'Camp',
  running: false,
}));
const ids = sessions.map((s) => s.id);
const floor = seat(ids);
const camera = { zoom: 1, angle: 0 };

describe('Journey camp', () => {
  it('keeps a deterministic triangle mesh and a single speaking cast in the clearing', () => {
    const terrain = clearing();
    expect(terrain.length % 18).toBe(0);
    expect(terrain.every(Number.isFinite)).toBe(true);
    const copy = clearing();
    expect(terrain.every((n, i) => n === copy[i])).toBe(true);
    const { room } = frame(
      { ...bounds(1440, 900), sessions: sessions.slice(0, 5), selected: sessions[1] },
      floor,
      camera,
    );
    const still = posedCrew(room, 1.4, false);
    const speaking = posedCrew(room, 1.4, true);
    expect(still.length % 11).toBe(0);
    expect(speaking.length).toBe(still.length);
    expect(speaking.every(Number.isFinite)).toBe(true);
    expect(speaking.some((n, i) => n !== still[i])).toBe(true);
    expect(room.crew[3].x).toBeGreaterThan(room.crew[4].x);
  });
  it.each([0, 1, 5, 8, 9, 10, 100])('keeps identities for %i sessions', (count) => {
    const cast = sessions.slice(0, count);
    const selected = cast.at(-1) ?? null;
    const view = frame(
      { ...bounds(390, 844), sessions: cast, selected },
      seat(ids.slice(0, count), selected?.id),
      camera,
    );
    expect(view.occupants.filter(Boolean)).toHaveLength(Math.min(count, 9));
    if (selected) expect(view.occupants[view.room.focus!]).toBe(selected);
    if (count >= 8)
      expect(view.room.crew.slice(0, 8).map((a) => a.name)).toEqual([
        'Po',
        'Mira',
        'Tuck',
        'Moth',
        'Pip',
        'Portrait',
        'Mira',
        'Tuck',
      ]);
  });
  it('alternates visitors without moving desks, reconnects, then promotes into a vacancy', () => {
    const nine = seat(ids.slice(0, 9), '8', floor);
    const ten = seat(ids.slice(0, 10), '9', nine);
    expect(nine.side).toBe(-ten.side);
    expect(ten.desks).toEqual(floor.desks);
    expect(seat(ids, '9', ten)).toEqual(ten);
    const back = seat(ids, '8', seat(ids, '0', ten));
    expect(back).toEqual(nine);
    expect(
      seat(
        ids.filter((id) => id !== '3'),
        '8',
        back,
      ).desks,
    ).toEqual(['0', '1', '2', '8', '4', '5', '6', '7']);
  });
  it.each([
    [390, 844],
    [700, 720],
    [767, 900],
    [1440, 900],
    [1586, 992],
  ])('projects every bearing into %i x %i outside the chat and dock', (width, height) => {
    const layout = bounds(width, height);
    const left = layout.compact ? 0 : layout.chatSize;
    const bottom = height - layout.dockHeight - (layout.compact ? layout.chatSize : 0);
    for (let step = 0; step < 24; step++) {
      const pose = (i: number) =>
        frame({ ...layout, sessions, selected: sessions[i % 8] }, floor, { angle: (i * Math.PI) / 12, zoom: 1.6 }).room;
      for (const ms of [0, 70, 140, 210, 280]) {
        const view = glide(pose(step), pose(step + 1), ms);
        for (const hit of view.hits) {
          if (
            !hit ||
            hit.x - Math.max(26, view.scale * 1.5) < left - 1e-6 ||
            hit.x + Math.max(26, view.scale * 1.5) > width + 1e-6 ||
            hit.labelY - view.scale * 2.65 < 72 ||
            hit.labelY + 26 > bottom
          )
            throw Error(JSON.stringify({ step, ms, hit }));
        }
      }
    }
  });
  it('crosses north by two degrees, retargets from the displayed projection and returns to Camp', () => {
    const pose = (degrees: number, slot?: number) =>
      frame({ ...bounds(1440, 900), sessions, selected: slot === undefined ? null : sessions[slot] }, floor, {
        zoom: slot === undefined ? 1.4 : 1,
        angle: (degrees * Math.PI) / 180,
      }).room;
    const camp = pose(359),
      po = pose(1, 0),
      mira = pose(16, 1);
    const halfway = glide(camp, po, 140);
    expect(halfway.angle).toBeCloseTo(2 * Math.PI);
    expect(halfway.scale).toBeCloseTo((camp.scale + po.scale) / 2);
    expect(glide(halfway, mira, 0).hits).toEqual(halfway.hits);
    expect(glide(halfway, mira, 0).focus).toBe(1);
    expect(glide(halfway, camp, 280)).toEqual(glide(camp, camp, 0));
  });
});

it.each([
  [390, 844],
  [1280, 800],
])('fits all 100 world sessions at minimum zoom on %i x %i', (width, height) => {
  const layout = bounds(width, height);
  const { locations } = placeWorld(
    sessions.map((s, i) => ({ id: s.id, campId: String(Math.floor(i / 30)), campName: 'Workspace', name: s.title })),
  );
  const world = sessions.map((s, i) => ({ ...s, location: { ...locations.get(s.id)!, home: i < 30 } }));
  for (const selected of [null, world[99]])
    for (const angle of [0, 0.75, 1.57, 3.5]) {
      const { room } = frame({ ...layout, sessions: world, selected }, floor, {
        angle,
        zoom: 0.4,
      });
      const pose = glide(room, room, 280);
      expect(pose.fires).toHaveLength(4);
      expect(pose.fires?.map((f) => f.start)).toEqual([0, 30, 60, 90]);
      expect(
        pose.hits.every(
          (hit) =>
            hit &&
            hit.x > (selected && !layout.compact ? layout.chatSize : 0) &&
            hit.x < width &&
            hit.y > 72 &&
            hit.labelY < height - layout.dockHeight - (selected && layout.compact ? layout.chatSize : 0),
        ),
      ).toBe(true);
    }
});

it('turns only the selected model toward the camera in local fire coordinates', () => {
  const actor = { name: 'Mira', x: 3, z: -4 };
  const mesh = crewMesh([actor], 0.8, null, 1.4, true);
  expect(mesh[9]).toBeCloseTo(Math.atan2(-3, 4));
  expect(crewMesh([actor], -1.5, null, 1.4, true)).toEqual(mesh);
  expect(crewMesh([actor], 0.8, 0, 1.4, true)[9]).toBeCloseTo(0.8);
});
