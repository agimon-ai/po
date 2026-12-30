import { campObjects, campRandom, type Scenery } from './campObjects';

// Ground-plane units, shared by the renderer, session targets and placement tests.
export const tile = { x: 36, z: 34 };
// Legacy single-room previews have their own fixed eight-seat composition.
export const stations = [
  [-2.8, 2.05],
  [2.8, 2.05],
  [0, 4.45],
  [2.55, -2.25],
  [-2.55, -2.25],
  [0, -4.5],
  [-4.6, 0],
  [4.6, 0],
] as const;
const bands = [
  { count: 7, radius: 4.25, stride: 3 },
  { count: 10, radius: 8.1, stride: 3 },
  { count: 13, radius: 11.95, stride: 5 },
];
export const campCapacity = bands.reduce((n, band) => n + band.count, 0);
export const fire = { x: 0, z: 0, w: 1.15, d: 1.15 };

// Flagship 5-habitat sanctuary (dual yurts, billabong, burrow, easel, perch) belongs to the origin clearing & default preview;
// every other workspace camp across the Outback gets its own unique procedural architecture, canvas tents & bushland!
export function isSignatureCamp(key?: string, radius = 4.6) {
  if (radius > 5.2) return false;
  if (!key || key === 'default') return true;
  return key.endsWith(',0,0]') || key === 'origin';
}
// Widths here are half-extents, including clearance for foliage and animation.
function footprint(x: number, z: number, w: number, d: number) {
  return { x, z, w, d };
}
type Bounds = ReturnType<typeof footprint>;
export function intersects(a: Bounds, b: Bounds) {
  return Math.abs(a.x - b.x) < a.w + b.w && Math.abs(a.z - b.z) < a.d + b.d;
}

// Each coprime stride visits every sector once, spreading the first arrivals
// around the fire. Small radial and angular offsets leave room for tails.
export function sessionOrbit(key: string, count: number) {
  const random = campRandom('orbit:' + key);
  const seats: Bounds[] = [];
  for (const band of bands) {
    const phase = random() * 2 * Math.PI;
    for (let i = 0; i < band.count && seats.length < count; i++) {
      const a = phase + ((i * band.stride + (random() - 0.5) * 0.05) * 2 * Math.PI) / band.count;
      const r = band.radius + (random() - 0.5) * 0.35;
      seats.push(footprint(Math.cos(a) * r, Math.sin(a) * r, 1.62, 1.62));
    }
  }
  return seats;
}

export type CampModel = ReturnType<typeof planCamp>;
export function planCamp(key: string, wild = false, count = 7, saved?: Scenery) {
  const { scenery, components } = campObjects(key, saved);
  const random = campRandom('props:' + key);
  const style = campRandom(key + ':composition');
  const seats = wild ? [] : sessionOrbit(key, count);
  const radius = Math.max(0, ...seats.map((s) => Math.hypot(s.x, s.z)));
  const occupied = wild ? [] : [fire, ...seats];
  // Keep the paths between fires clear of scenery.
  occupied.push(footprint(0, 0, tile.x / 2, 0.58), footprint(0, 0, 0.58, tile.z / 2));
  function scatter(count: number, w: number, d: number, candidate: () => [number, number]) {
    const sites: Bounds[] = [];
    for (let attempt = 0; attempt < count * 15 && sites.length < count; attempt++) {
      const [x, z] = candidate();
      const area = footprint(x, z, w, d);
      if (Math.abs(x) + w > tile.x / 2 - 0.15 || Math.abs(z) + d > tile.z / 2 - 0.15) continue;
      if (occupied.some((other) => intersects(area, other))) continue;
      occupied.push(area);
      sites.push(area);
    }
    return sites;
  }
  // A single shelter can sit off to one side. Paired tents stay behind
  // the last occupied orbit so the light strand never crosses a seat.
  const side = style() < 0.5 ? -1 : 1;
  const paired = style() < 0.48;
  const back = Math.min(15.1, radius + 3.15);
  const tents = wild
    ? []
    : (paired ? [-1, 1] : [side]).flatMap((sign) =>
        scatter(1, 2.1, 1.7, () => [
          sign * ((radius > 10 ? 6 : 3.1) + random() * (paired ? 4.1 : 6.4)),
          -back + (random() - 0.15) * (paired ? 1.7 : 3.8),
        ]),
      );
  const gear = tents.flatMap((tent) =>
    scatter(style() < 0.28 ? 2 : 1, 0.66, 0.54, () => [
      tent.x + Math.sign(tent.x) * (2.85 + random() * 1.7),
      tent.z + random() * 3.4 - 0.6,
    ]),
  );
  const grove = style();
  const trees =
    wild || grove < 0.12
      ? []
      : (grove < 0.7 ? [-side] : [-1, 1]).flatMap((sign) =>
          scatter(1, 1.85, 1.35, () => [
            sign * (radius + 3.25 + random() * Math.min(4, 12.5 - radius)),
            -2 - random() * (radius + 3),
          ]),
        );
  const logs = wild
    ? []
    : scatter(1 + Math.floor(style() * 3), 1.32, 0.94, () => [
        (random() - 0.5) * (radius * 2 + 7),
        (random() < 0.27 ? -1 : 1) * (radius + 2.65 + random() * 1.2),
      ]);
  if (!wild) occupied.push(footprint(0, 0, radius + 1, radius + 1));
  // Decide whether to break the open ground first. Never repopulate gaps
  // between landmarks just because another plant would fit.
  // Mix adjacent grid keys before sampling so consecutive tiles don't alternate.
  const relief = campRandom('landscape:' + Math.floor(campRandom(key)() * 0x100000000));
  const field = (): [number, number] => [(relief() - 0.5) * tile.x, (relief() - 0.5) * tile.z];
  const chance = relief();
  const patches = wild ? (chance < 0.55 ? 0 : 1) : 2 + Math.floor(chance * 4);
  const rocks: Bounds[] = [],
    bushes: Bounds[] = [],
    scrub: Bounds[] = [],
    grass: Bounds[] = [],
    flowers: Bounds[] = [];
  for (let i = 0; i < patches; i++) {
    const stone = relief() < 0.5;
    const [anchor] = stone ? scatter(1, 0.85, 0.68, field) : scatter(1, 1.02, 0.79, field);
    if (!anchor) continue;
    (stone ? rocks : bushes).push(anchor);
    if (wild ? chance < 0.85 : relief() < 0.5) continue;
    const nearby = (): [number, number] => {
      const angle = relief() * 2 * Math.PI;
      const distance = 1.25 + relief() * 1.6;
      return [anchor.x + Math.cos(angle) * distance, anchor.z + Math.sin(angle) * distance];
    };
    scrub.push(...scatter(1 + Math.floor(relief() * 2), 0.62, 0.5, nearby));
    if (!wild) {
      grass.push(...scatter(1 + Math.floor(relief() * 3), 0.56, 0.34, nearby));
      flowers.push(...scatter(Math.floor(relief() * 3), 0.36, 0.31, nearby));
    }
  }
  return {
    key,
    fire,
    seats,
    radius,
    scenery,
    tents: components('tent', tents),
    trees: components('tree', trees),
    gear: components('gear', gear),
    logs: components('log', logs),
    rocks: components('rock', rocks),
    bushes: components('bush', bushes),
    scrub: components('scrub', scrub),
    grass: components('grass', grass),
    flowers: components('flowers', flowers),
  };
}

// Socket positions shared by the timber poles, wire and animated bulbs.
export function stringLight(tents: CampModel['tents'], u: number) {
  const [a, b] = tents;
  return { x: a.x + (b.x - a.x) * u, z: a.z + (b.z - a.z) * u, y: 3.1 - 0.63 * Math.sin(u * Math.PI) };
}
