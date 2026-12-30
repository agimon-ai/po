import { expect, it } from 'vitest';

import { crewMesh, crewPose, species, type CrewPose } from '../../src/extensions/(frontend)/template/_views/crewMesh';
import { posedCrew } from '../../src/extensions/(frontend)/template/_views/JourneySceneRenderer';
import { roomGeometry } from '../../src/extensions/(frontend)/template/_views/studioScene';

const pip = { id: 'pip', name: 'Pip', x: 0, z: -3 };

it('keeps Pip planted while breathing through the former jump interval', () => {
  const still = crewMesh([pip], 0, null, 4, true);
  for (const seconds of [4.25, 4.75, 9.25]) {
    const mesh = crewMesh([pip], 0, null, seconds, true);
    // Two shadows, sixteen tail segments, torso, belly, leg and foot.
    expect(mesh.slice(18 * 11, 22 * 11)).toEqual(still.slice(18 * 11, 22 * 11));
    expect(mesh).not.toEqual(still);
  }
});

it.each(species)('distinguishes work from speech and idle for %s', (name) => {
  const actor = { ...pip, name };
  const idle = crewMesh([actor], 0, null, 1, true);
  const working = crewMesh([{ ...actor, running: true }], 0, null, 1, true);
  const talking = crewMesh([{ ...actor, speaking: true }], 0, null, 1, true);
  expect(working).not.toEqual(idle);
  expect(talking).not.toEqual(working);
  expect(talking).not.toEqual(idle);
});

it('crossfades work and speech while turning by the short arc and retargets from the displayed pose', () => {
  const actor = { ...pip, running: true };
  const work = crewPose(actor, 3.1, true, false, 1);
  expect(work).toMatchObject({ work: 1, speech: 0 });
  const greeting = crewPose({ ...actor, speaking: true }, -3.1, true, false, 1.05, work);
  expect(greeting.yaw).toBeGreaterThan(3.1);
  expect(greeting.yaw).toBeLessThan(Math.PI);
  expect(greeting.speech).toBeGreaterThan(0);
  expect(greeting.speech).toBeLessThan(1);
  expect(greeting.work + greeting.speech).toBeCloseTo(1);
  expect(crewPose(actor, 0, false, false, 1.05, greeting)).toEqual(greeting);
  expect(crewPose(actor, 0, false, false, 3, greeting).work).toBeCloseTo(1);
});

it('tracks sessions across seat changes and settles immediately under reduced motion', () => {
  const room = roomGeometry(390, 844, { angle: 1, zoom: 1 }, null, [], false);
  const other = { ...pip, id: 'other', running: true };
  const previous = new Map<string, CrewPose>();
  posedCrew({ ...room, crew: [pip, other] }, 1, false, undefined, undefined, previous);
  const next = new Map<string, CrewPose>();
  const focused = { ...room, crew: [other, pip], focus: 1 };
  posedCrew(focused, 1.05, true, undefined, previous, next);
  expect(next.get('other')).toMatchObject({ work: 1, speech: 0 });
  expect(next.get('pip')?.yaw).toBeCloseTo(1 - Math.exp(-0.5));
  const reduced = { ...focused, reducedMotion: true };
  expect(posedCrew(reduced, 1.05, true, undefined, previous, next)).toEqual(posedCrew(reduced, 10, true));
  expect(next.get('pip')).toMatchObject({ yaw: 1, speech: 1 });
});
