import { expect, it } from 'vitest';

import { searchCrew } from '../../src/extensions/(frontend)/template/_domain/crew';

it.each([0, 1, 5, 8, 9, 100])('keeps all %i sessions searchable beyond the eight visible stations', (count) => {
  const sessions = Array.from({ length: count }, (_, i) => ({
    id: 'workspace/' + i,
    name: 'Build',
    profileName: 'Po',
    status: i === 8 ? 'Offline' : 'Idle',
  }));
  const general = { id: 'home/0', name: 'Build', profileName: 'Moth', status: 'Idle' };
  expect(searchCrew(sessions, [...sessions, general], ' build ')).toEqual({ stations: sessions, general: [general] });
  expect(searchCrew(sessions, [general], 'pO')).toEqual({ stations: sessions, general: [] });
  expect(searchCrew(sessions, [general], 'offline').stations).toEqual(sessions.slice(8, 9));
  expect(searchCrew(sessions, [general], 'workspace/99').stations).toEqual(sessions.slice(99));
  expect(searchCrew(sessions, [general], 'not found')).toEqual({ stations: [], general: [] });
});
