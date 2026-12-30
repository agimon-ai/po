import { describe, expect, it } from 'vitest';

import { homeAppEntries, homePageRoute, homeTileColumns, placeTiles } from '../src/components/homeApps';

const ids = Array.from({ length: 6 }, (_, i) => `00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`);
const person = { issuer: 'https://identity.example', subject: 'person' };
// The calendar's page joins every computer, so its fill says so and Home shows it once per person.
const read = (host: string) => [{ pluginId: `${host}/calendar`, id: 'calendar', data: { combinesComputers: true } }];
describe('native Home tile placement', () => {
  it('keeps phone widths in a natural-height stack and enables the grid only on wider content', () => {
    expect([0, 320, 340, 370, 430, 599, 600, 959, 960, 1200].map(homeTileColumns)).toEqual([
      1, 1, 1, 1, 1, 1, 2, 2, 4, 4,
    ]);
  });
  it('places every named size in reading order and reserves tall cells', () => {
    expect(placeTiles(['small', 'tall', 'wide', 'large'], 4)).toEqual([
      { row: 0, column: 0, rowSpan: 1, columnSpan: 1 },
      { row: 0, column: 1, rowSpan: 2, columnSpan: 1 },
      { row: 0, column: 2, rowSpan: 1, columnSpan: 2 },
      { row: 1, column: 2, rowSpan: 2, columnSpan: 2 },
    ]);
  });
  it('clamps wide spans to one column without changing tall spans', () => {
    expect(placeTiles(['wide', 'large', 'tall', 'small'], 1)).toEqual([
      { row: 0, column: 0, rowSpan: 1, columnSpan: 1 },
      { row: 1, column: 0, rowSpan: 2, columnSpan: 1 },
      { row: 3, column: 0, rowSpan: 2, columnSpan: 1 },
      { row: 5, column: 0, rowSpan: 1, columnSpan: 1 },
    ]);
  });
  it('does not backfill earlier gaps or overlap occupied cells', () => {
    const placements = placeTiles(['small', 'wide', 'large', 'small', 'tall', 'wide'], 2);
    const occupied = new Set<string>();
    let previous = -1;
    for (const tile of placements) {
      expect(tile.row * 2 + tile.column).toBeGreaterThan(previous);
      previous = tile.row * 2 + tile.column;
      for (let row = tile.row; row < tile.row + tile.rowSpan; row++)
        for (let column = tile.column; column < tile.column + tile.columnSpan; column++) {
          const cell = `${row}:${column}`;
          expect(occupied.has(cell)).toBe(false);
          expect(column).toBeLessThan(2);
          occupied.add(cell);
        }
    }
  });
  it('rejects invalid column counts', () => {
    for (const columns of [0, -1, 1.5, NaN]) expect(() => placeTiles(['small'], columns)).toThrow('positive integer');
  });
});

describe('native Home plugin pages', () => {
  it('deduplicates the same app only for the same principal', () => {
    const entries = homeAppEntries(
      [
        { id: ids[0]!, person },
        { id: ids[1]!, person },
        { id: ids[2]!, person: { ...person, subject: 'other' } },
        { id: ids[3]!, person: { ...person, issuer: 'https://other.example' } },
        { id: ids[4]! },
        { id: ids[5]! },
      ],
      read,
    );
    // With several accounts on the phone, unlinked computers share one calendar of their own.
    expect(entries.map((entry) => entry.hostId)).toEqual([ids[0], ids[2], ids[3], ids[4]]);
  });
  it('shows one card for the phone account and its unlinked computers, since the page combines them', () => {
    const entries = homeAppEntries([{ id: ids[4]! }, { id: ids[0]!, person }, { id: ids[5]! }], read);
    expect(entries.map((entry) => entry.hostId)).toEqual([ids[4]]);
    expect(homeAppEntries([{ id: ids[4]! }, { id: ids[5]! }], read).map((entry) => entry.hostId)).toEqual([ids[4]]);
  });
  it('keeps one card per computer for a plugin whose page reads only its own computer', () => {
    const own = (host: string) => [{ pluginId: `${host}/agiflow`, id: 'agiflow' }];
    const hosts = [{ id: ids[0]!, person }, { id: ids[1]!, person }, { id: ids[4]! }, { id: ids[5]! }];
    expect(homeAppEntries(hosts, own).map((entry) => entry.hostId)).toEqual([ids[0], ids[1], ids[4], ids[5]]);
  });
  it('shows a global-data tile once per person, from the first connected computer, and marks it global', () => {
    const shared = (host: string) => [
      { pluginId: `${host}/unsendbox`, id: 'unsendbox', data: { dataScope: 'global' } },
    ];
    const hosts = [
      { id: ids[0]!, person, connected: false },
      { id: ids[1]!, person, connected: true },
      { id: ids[2]!, person: { ...person, subject: 'other' }, connected: false },
    ];
    const entries = homeAppEntries(hosts, shared);
    // The offline first computer is skipped; another person keeps their own card even while offline.
    expect(entries.map((entry) => [entry.hostId, entry.global])).toEqual([
      [ids[1], true],
      [ids[2], true],
    ]);
    // Host-scoped tiles stay per computer and are not marked global.
    expect(homeAppEntries(hosts, (host) => [{ pluginId: `${host}/seo`, id: 'seo' }]).map((e) => e.global)).toEqual([
      false,
      false,
      false,
    ]);
  });
  it('qualifies navigation with the actual supplying host', () => {
    expect(homePageRoute(ids[1]!, 'calendar')).toEqual({ pageId: `${ids[1]}/calendar`, title: 'Calendar' });
    expect(homePageRoute(ids[0]!, `${ids[1]}/profiles`)).toEqual({ pageId: `${ids[1]}/profiles`, title: 'Profiles' });
    const entry = homeAppEntries(
      [
        { id: ids[0]!, person },
        { id: ids[1]!, person },
      ],
      (host) => (host === ids[0] ? [] : read(host)),
    )[0]!;
    expect(homePageRoute(entry.hostId, entry.fill.id).pageId).toBe(`${ids[1]}/calendar`);
  });
});
