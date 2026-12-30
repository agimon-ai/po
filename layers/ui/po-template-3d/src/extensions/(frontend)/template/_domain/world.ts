import type { Scenery } from './campObjects';
import { planCamp, campCapacity, tile, type CampModel } from './campPlacement';
export interface WorldSession {
  id: string;
  name: string;
  campId: string | null;
  campName: string;
}

export interface Site {
  owner: string | null;
  col: number;
  row: number;
  seats: string[];
  scenery?: Scenery;
}

// Deterministic organic sub-tile world offset so remote camps never align on rigid grid rows or columns.
// Keeps the origin sanctuary (0, 0) anchored at exact (0, 0) while breaking grid symmetry everywhere else.
export function siteWorldPosition(col: number, row: number) {
  if (col === 0 && row === 0) return { x: 0, z: 0 };
  const h1 = Math.sin(col * 127.1 + row * 311.7) * 43758.5453123;
  const h2 = Math.sin(col * 269.5 + row * 183.3) * 43758.5453123;
  const rx = h1 - Math.floor(h1) - 0.5;
  const rz = h2 - Math.floor(h2) - 0.5;
  return {
    x: Math.round((col * tile.x + rx * 11.6) * 100) / 100,
    z: Math.round((row * tile.z + rz * 10.4) * 100) / 100,
  };
}

// Organic Outback constellation order: spreads camps across diagonals and varied bearings instead of a rigid "+" cross.
const CONSTELLATION_RING: readonly [number, number][] = [
  [0, 0],
  [1, -1],
  [-1, -1],
  [1, 1],
  [-1, 1],
  [-2, 0],
  [2, -1],
  [0, -2],
  [2, 1],
  [-2, -1],
  [0, 2],
  [-2, 1],
  [1, 0],
  [-1, 0],
  [0, -1],
  [0, 1],
];

// Add the nearest organic free site. Never reflow placed sites as the roster grows.
function nextSite(sites: Site[], owner: Site['owner']) {
  const used = new Set(sites.map((s) => `${s.col}:${s.row}`));
  const anchor = sites.find((s) => s.owner === owner);
  const col = anchor?.col ?? 0,
    row = anchor?.row ?? 0;
  for (const [dx, dz] of CONSTELLATION_RING) {
    if (!used.has(`${col + dx}:${row + dz}`)) {
      return { owner, col: col + dx, row: row + dz, seats: [] as string[] };
    }
  }
  for (let r = 2; ; r++) {
    const candidates: [number, number][] = [];
    for (let dz = -r; dz <= r; dz++) {
      for (let dx = -r; dx <= r; dx++) {
        if (Math.max(Math.abs(dx), Math.abs(dz)) !== r || used.has(`${col + dx}:${row + dz}`)) continue;
        candidates.push([dx, dz]);
      }
    }
    // Sort ring candidates with a golden-angle spiral preference so outer camps keep an organic scatter.
    candidates.sort(([ax, az], [bx, bz]) => {
      const da = ax * ax + az * az;
      const db = bx * bx + bz * bz;
      if (Math.abs(da - db) > 2) return da - db;
      const aa = (Math.atan2(az, ax) + Math.PI * 2 + r * 2.399963) % (Math.PI * 2);
      const ab = (Math.atan2(bz, bx) + Math.PI * 2 + r * 2.399963) % (Math.PI * 2);
      return aa - ab;
    });
    if (candidates.length) {
      const [dx, dz] = candidates[0];
      return { owner, col: col + dx, row: row + dz, seats: [] as string[] };
    }
  }
}

export function restoreSites(value: unknown): Site[] {
  if (!Array.isArray(value)) return [];
  const used = new Set<string>();
  const seated = new Set<string>();
  const valid = value.every((site) => {
    if (
      !site ||
      !(site.owner === null || typeof site.owner === 'string') ||
      ![site.col, site.row].every((n) => Number.isInteger(n) && Math.abs(n) < 1000) ||
      !Array.isArray(site.seats) ||
      site.seats.length > campCapacity
    )
      return false;
    const key = `${site.col}:${site.row}`;
    if (used.has(key)) return false;
    used.add(key);
    for (const id of site.seats) {
      const seat = JSON.stringify([site.owner, id]);
      if (typeof id !== 'string' || seated.has(seat)) return false;
      seated.add(seat);
    }
    return true;
  });
  return valid ? value : [];
}

// Empty seats are held for sessions which may disappear during reconnect.
// Save reservation ids, coordinates and appearance props, never session content.
export function placeWorld(
  sessions: readonly WorldSession[],
  previous: readonly Site[] = [],
  cache?: ReadonlyMap<string, CampModel>,
) {
  const sites = previous.map((site) => ({ ...site, seats: [...site.seats] }));
  const live = new Map(sessions.map((s) => [s.id, s]));
  for (const { id, campId } of sessions) {
    if (sites.some((site) => site.owner === campId && site.seats.includes(id))) continue;
    let site = sites.find((site) => site.owner === campId && site.seats.length < campCapacity);
    if (!site) {
      site = nextSite(sites, campId);
      sites.push(site);
    }
    site.seats.push(id);
  }
  const groups = new Map<string | null, WorldSession[][]>();
  const models = new Map<string, CampModel>();
  const locations = new Map<
    string,
    { model: CampModel; site: string; x: number; z: number; slot: number; name: string }
  >();
  for (const reservation of sites) {
    const { owner, col, row, seats } = reservation;
    const members: WorldSession[] = [];
    const site = JSON.stringify([owner, col, row]);
    const old = cache?.get(site);
    const model =
      old && old.seats.length === seats.length && old.scenery === reservation.scenery
        ? old
        : planCamp(site, false, seats.length, reservation.scenery);
    reservation.scenery = model.scenery;
    models.set(site, model);
    const pos = siteWorldPosition(col, row);
    seats.forEach((id, slot) => {
      const session = live.get(id);
      if (!session || session.campId !== owner) return;
      members.push(session);
      locations.set(id, {
        site,
        model,
        x: pos.x,
        z: pos.z,
        slot,
        name: session.campName,
      });
    });
    if (!members.length) continue;
    const clearings = groups.get(owner) ?? [];
    clearings.push(members);
    groups.set(owner, clearings);
  }
  const camps = Array.from(groups, ([id, clearings]) => ({
    id,
    name: clearings[0][0].campName,
    members: clearings.flat(),
    clearings,
  }));
  return { camps, sites, locations, models };
}
export function groupCamps(sessions: readonly WorldSession[]) {
  return placeWorld(sessions).camps;
}
