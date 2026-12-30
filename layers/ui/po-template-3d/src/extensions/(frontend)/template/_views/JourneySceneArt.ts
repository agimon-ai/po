import { campRandom, detailRandom } from '../_domain/campObjects';
import { isSignatureCamp, planCamp, campCapacity, tile, intersects } from '../_domain/campPlacement';
import { campMesh } from './campMesh';

export type HabitatKind = 'pond' | 'perch' | 'burrow' | 'easel' | 'desk';

export interface CampHabitat {
  kind: HabitatKind;
  x: number;
  y: number;
  z: number;
  faceX: number;
  faceZ: number;
}

// Expansive species-authentic Outback working habitats spread generously across the sanctuary valley.
export const campHabitats: Record<string, CampHabitat> = {
  Mira: { kind: 'pond', x: 7.45, y: -0.06, z: 3.65, faceX: 5.2, faceZ: 3.1 },
  Moth: { kind: 'perch', x: 6.45, y: 1.7, z: -2.95, faceX: 0, faceZ: 0 },
  Tuck: { kind: 'burrow', x: -5.55, y: 0, z: 4.85, faceX: -7.55, faceZ: 4.15 },
  Pip: { kind: 'easel', x: -7.35, y: 0, z: -1.65, faceX: -8.75, faceZ: -2.25 },
  Po: { kind: 'desk', x: 1.25, y: 0, z: -5.45, faceX: 0.45, faceZ: -6.35 },
};

// High, airy catenary festoon string-light arches curving cleanly across open northern sky (never crossing the tent!).
export const campFestoonSpans: readonly {
  a: readonly [number, number, number];
  b: readonly [number, number, number];
  sag: number;
  bulbs: number;
}[] = [
  { a: [-1.45, 2.85, -6.55], b: [2.65, 2.75, -6.75], sag: 0.32, bulbs: 6 },
  { a: [2.65, 2.75, -6.75], b: [8.35, 3.35, -3.95], sag: 0.42, bulbs: 8 },
];

export type FestoonSpan = {
  a: readonly [number, number, number];
  b: readonly [number, number, number];
  sag: number;
  bulbs: number;
};

// Returns physically anchored festoon spans matching each camp's actual architecture (zero floating lights!).
export function campFestoonsFor(layout: ReturnType<typeof planCamp>): readonly FestoonSpan[] {
  if (isSignatureCamp(layout.key, layout.radius)) return campFestoonSpans;
  if (layout.tents.length >= 2) {
    const [t0, t1] = layout.tents;
    const dist = Math.hypot(t1.x - t0.x, t1.z - t0.z);
    if (dist > 3.2 && dist < 18) {
      return [
        {
          a: [t0.x, 2.55, t0.z],
          b: [t1.x, 2.55, t1.z],
          sag: Math.min(0.65, 0.22 + dist * 0.03),
          bulbs: Math.max(5, Math.min(10, Math.round(dist * 0.72))),
        },
      ];
    }
  }
  return [];
}

// Deterministic hash in [0, 1) from any camp key for asymmetric clearing rotation, archetype & soil warmth.
export function campSeedValue(key?: string) {
  if (!key) return 0.25;
  return campRandom('seed:' + key)();
}

// Shared macro Australian Outback geography (mirrored identically in GLSL terrain shader):
// continuous diagonal meandering river, Red Centre sandstone escarpment ranges & Eucalyptus gallery forest fields.
export function outbackGeography(wx: number, wz: number) {
  // Primary Outback River: sweeping natural S-curve meandering NW -> SE across the valley with billabong swellings.
  const u1 = wx * 0.76 + wz * 0.65;
  const v1 = -wx * 0.65 + wz * 0.76;
  const vRiver1 =
    20.5 + 22.0 * Math.sin(u1 * 0.019 + 0.55) + 9.5 * Math.sin(u1 * 0.049 - 1.4) + 3.8 * Math.cos(u1 * 0.092 + 0.4);
  const riverWidth1 = 3.1 + 1.9 * Math.sin(u1 * 0.031 + 1.5) + 0.85 * Math.cos(u1 * 0.071 - 0.6);

  // Secondary Northern Tributary: flows in from the ENE and joins the primary river in a natural Y-confluence (never an X-crossing!).
  const u2 = wx * 0.94 - wz * 0.34;
  const v2 = wx * 0.34 + wz * 0.94;
  const vRiver2 = -74.0 + 19.0 * Math.sin(u2 * 0.021 - 0.6) + 8.0 * Math.cos(u2 * 0.052 + 1.1);
  const riverWidth2 = 2.2 + 1.25 * Math.sin(u2 * 0.039 - 0.9);

  const d1 = Math.abs(v1 - vRiver1) - riverWidth1;
  // Terminate tributary cleanly once it joins the primary channel (v1 > vRiver1 is the SW bank).
  const confT = Math.max(0, Math.min(1, (v1 - vRiver1 + 1.5) / 6.0));
  const d2 = Math.abs(v2 - vRiver2) - riverWidth2 + confT * confT * (3 - 2 * confT) * 38.0;
  // Smooth-min widens the river gracefully at the Y-confluence pool.
  const hConf = Math.max(0, 3.2 - Math.abs(d1 - d2)) / 3.2;
  const riverDist = Math.min(d1, d2) - hConf * hConf * 3.2 * 0.25;

  const redRidge = 0.5 + 0.3 * Math.sin(wx * 0.021 - wz * 0.015 + 1.2) + 0.2 * Math.cos(wx * 0.034 + wz * 0.028 - 0.7);
  const groveField =
    0.5 + 0.32 * Math.cos(wx * 0.026 + wz * 0.019 - 0.5) + 0.18 * Math.sin(wx * 0.047 - wz * 0.031 + 2.1);
  const ridgeAngle = 0.42 + 0.55 * Math.sin(wx * 0.014 + wz * 0.012);

  const region =
    riverDist < 10 ? 'Riverbend' : redRidge > 0.62 ? 'Red Ridge' : groveField > 0.58 ? 'Gum Hollow' : 'Spinifex Flat';

  return { riverDist, redRidge, groveField, ridgeAngle, region };
}

export function clearing(_key = 'default', layout = planCamp(_key)) {
  const data = Array.from(campMesh(layout, false));
  const { sin, cos, PI } = Math;
  function tri(a: number[], b: number[], c: number[], paint: number, light: number) {
    const rgb = [16, 8, 0].map((n) => Math.min(1, (((paint >> n) & 255) * light) / 255));
    for (const p of [a, b, c]) data.push(p[0], p[1], p[2], ...rgb);
  }
  function mesh(
    x: number,
    y: number,
    z: number,
    w: number,
    h: number,
    d: number,
    color: number,
    rings = [1, 1],
    n = 8,
    angle = 0,
  ) {
    let prev: number[][] | undefined;
    rings.forEach((r, k) => {
      const Y = y + (h * k) / (rings.length - 1),
        pts = Array.from({ length: n }, (_, j) => {
          const t = (j * 2 * PI) / n + angle;
          return [x + r * w * cos(t), Y, z + r * d * sin(t)];
        });
      if (prev)
        for (let j = 0; j < n; j++) {
          const i = (j + 1) % n,
            t = ((j + 0.5) * 2 * PI) / n + angle,
            L = 0.92 + 0.08 * sin(t) - 0.06 * cos(t) + 0.08 * (rings[k - 1] - r);
          tri(prev[j], prev[i], pts[i], color, L);
          tri(prev[j], pts[i], pts[j], color, L);
          if (k === rings.length - 1) tri(pts[j], pts[i], [x, Y, z], color, 1.04);
        }
      prev = pts;
    });
  }
  // True rigid-body rotated 3D cuboid (no shearing when angle !== 0, solid 6-face volume).
  function box(x: number, y: number, z: number, w: number, h: number, d: number, col: number, angle = 0) {
    const hw = w * 0.5,
      hd = d * 0.5;
    const ca = cos(angle),
      sa = sin(angle);
    const pt = (lx: number, ly: number, lz: number) => [x + lx * ca + lz * sa, ly, z - lx * sa + lz * ca];
    const b0 = pt(-hw, y, -hd),
      b1 = pt(hw, y, -hd),
      b2 = pt(hw, y, hd),
      b3 = pt(-hw, y, hd);
    const t0 = pt(-hw, y + h, -hd),
      t1 = pt(hw, y + h, -hd),
      t2 = pt(hw, y + h, hd),
      t3 = pt(-hw, y + h, hd);
    const sides: [number[], number[], number[], number[], number][] = [
      [b0, b1, t1, t0, 0.88],
      [b1, b2, t2, t1, 0.96],
      [b2, b3, t3, t2, 1.02],
      [b3, b0, t0, t3, 0.91],
    ];
    for (const [p0, p1, p2, p3, shade] of sides) {
      tri(p0, p1, p2, col, shade);
      tri(p0, p2, p3, col, shade);
    }
    tri(t0, t1, t2, col, 1.05);
    tri(t0, t2, t3, col, 1.05);
  }
  function strut(a: number[], b: number[], radius: number, col: number) {
    const dx = b[0] - a[0],
      dy = b[1] - a[1],
      dz = b[2] - a[2];
    const len = Math.hypot(dx, dy, dz) || 1;
    const ux = dx / len,
      uy = dy / len,
      uz = dz / len;
    const px = Math.abs(uy) > 0.9 ? 1 : -uz,
      pz = Math.abs(uy) > 0.9 ? 0 : ux;
    const plen = Math.hypot(px, pz) || 1;
    const bx = (px / plen) * radius,
      bz = (pz / plen) * radius;
    const qx = -uy * bz,
      qy = uz * bx - ux * bz,
      qz = uy * bx;
    const ring = (p: number[]) => [
      [p[0] + bx, p[1], p[2] + bz],
      [p[0] + qx, p[1] + qy, p[2] + qz],
      [p[0] - bx, p[1], p[2] - bz],
      [p[0] - qx, p[1] - qy, p[2] - qz],
    ];
    const rA = ring(a),
      rB = ring(b);
    for (let k = 0; k < 4; k++) {
      const n = (k + 1) % 4;
      tri(rA[k], rA[n], rB[n], col, 0.95 + (k % 2) * 0.08);
      tri(rA[k], rB[n], rB[k], col, 0.95 + (k % 2) * 0.08);
    }
  }

  // Broad, pillowy Studio Ghibli / Breath of the Wild foliage cloud for Australian Ghost Gum canopies.
  function canopyPuff(
    cx: number,
    cy: number,
    cz: number,
    rx: number,
    ry: number,
    rz: number,
    paint: number,
    rot: number,
  ) {
    const segs = 16;
    const rings = [
      { y: -0.78, r: 0.56 },
      { y: -0.34, r: 0.96 },
      { y: 0.08, r: 1.02 },
      { y: 0.52, r: 0.84 },
      { y: 0.86, r: 0.42 },
    ];
    const top = [cx, cy + ry, cz];
    const bottom = [cx, cy - ry * 0.86, cz];
    const ringPts = rings.map((ring) =>
      Array.from({ length: segs }, (_, i) => {
        const a = (i * 2 * PI) / segs + rot;
        const wobble = 1 + 0.065 * sin(a * 3 + rot) + 0.03 * cos(a * 5 - rot * 0.7);
        return [cx + cos(a) * rx * ring.r * wobble, cy + ry * ring.y, cz + sin(a) * rz * ring.r * wobble];
      }),
    );
    for (let i = 0; i < segs; i++) {
      const j = (i + 1) % segs;
      tri(bottom, ringPts[0][j], ringPts[0][i], paint, 0.8);
      for (let r = 0; r < ringPts.length - 1; r++) {
        const shade = 0.86 + r * 0.055;
        tri(ringPts[r][i], ringPts[r][j], ringPts[r + 1][j], paint, shade);
        tri(ringPts[r][i], ringPts[r + 1][j], ringPts[r + 1][i], paint, shade);
      }
      tri(ringPts[ringPts.length - 1][i], ringPts[ringPts.length - 1][j], top, paint, 1.08);
    }
  }

  // Properly proportioned Australian Ghost Gum / Eucalyptus tree with curved pale bark, mossy root mound, and lush layered foliage clouds.
  function gumTree(
    tx: number,
    tz: number,
    scale: number,
    side: number,
    tone: number,
    form: number,
    rand: () => number,
  ) {
    const canopy =
      tone < 0.45
        ? [0x3d6238, 0x5d8242, 0x87a64d, 0x2c4a32]
        : tone < 0.78
          ? [0x35604d, 0x508467, 0x7da868, 0x264842]
          : [0x4c6b36, 0x6f9243, 0xa2b856, 0x35502e];
    const barkLight = tone < 0.5 ? 0xd7bea2 : 0xcab096;
    const barkBase = tone < 0.5 ? 0x9b7054 : 0x8d6750;

    // Flared organic buttress roots merging smoothly into the grass (no flat polygon coaster!).
    for (let r = 0; r < 4; r++) {
      const a = (r * PI) / 2 + 0.45 + rand() * 0.35;
      strut(
        [tx + cos(a) * 0.14 * scale, 0.34 * scale, tz + sin(a) * 0.14 * scale],
        [tx + cos(a) * 0.64 * scale, 0.042, tz + sin(a) * 0.58 * scale],
        0.105 * scale,
        barkBase,
      );
    }
    mesh(
      tx + 0.42 * scale,
      0.044,
      tz + 0.32 * scale,
      0.19 * scale,
      0.12 * scale,
      0.16 * scale,
      0x8a6958,
      [1, 0.72],
      6,
      rand(),
    );
    mesh(
      tx - 0.46 * scale,
      0.044,
      tz - 0.18 * scale,
      0.15 * scale,
      0.09 * scale,
      0.14 * scale,
      0x7b5d4e,
      [1, 0.68],
      6,
      rand(),
    );
    function limb(points: [number, number, number, number][], col: number) {
      const rings = points.map(([lx, ly, lz, r]) =>
        Array.from({ length: 8 }, (_, i) => {
          const a = (i * 2 * PI) / 8;
          return [tx + side * lx * scale + r * scale * cos(a), 0.06 + ly * scale, tz + lz * scale + r * scale * sin(a)];
        }),
      );
      rings.slice(1).forEach((ring, k) => {
        const prev = rings[k];
        const segCol = k === 0 ? barkBase : col;
        ring.forEach((p, i) => {
          const j = (i + 1) % 8,
            l = 0.9 + 0.12 * cos((i * PI) / 4) + rand() * 0.06;
          tri(prev[i], prev[j], p, segCol, l);
          tri(prev[j], ring[j], p, segCol, l);
        });
      });
    }
    // Graceful curving Ghost Gum trunk + two reaching upper boughs.
    limb(
      [
        [0, 0, 0, 0.44],
        [0.14, 0.95, -0.05, 0.3],
        [0.34, 1.95, 0.04, 0.22],
        [0.62, 3.0, 0.08, 0.15],
        [0.78, 3.85, 0.02, 0.09],
      ],
      barkLight,
    );
    limb(
      [
        [0.24, 1.55, 0.02, 0.19],
        [-0.36, 2.25, 0.18, 0.14],
        [-0.86, 2.85, 0.22, 0.09],
      ],
      barkLight,
    );
    limb(
      [
        [0.42, 2.25, 0.06, 0.16],
        [1.05, 2.75, -0.18, 0.11],
        [1.45, 3.15, -0.25, 0.06],
      ],
      barkLight,
    );
    // Cleanly tiered, sculptural eucalyptus foliage crown (9 staggered organic clouds for lush Ghibli silhouettes!).
    const puffs: [number, number, number, number, number, number, number][] = [
      [0.48, 4.18, 0.0, 1.58, 0.92, 1.44, canopy[1]],
      [-0.96, 3.45, 0.24, 1.34, 0.8, 1.22, canopy[0]],
      [1.52, 3.55, -0.26, 1.28, 0.76, 1.16, canopy[2]],
      [0.24, 4.86, -0.1, 1.14, 0.68, 1.04, canopy[2]],
      [-0.36, 3.72, -0.88, 1.16, 0.7, 1.04, canopy[3]],
      [0.92, 3.22, 0.68, 1.02, 0.62, 0.92, canopy[0]],
      [-1.42, 3.96, -0.28, 0.84, 0.54, 0.78, canopy[1]],
      [1.18, 4.38, 0.36, 0.88, 0.54, 0.82, canopy[2]],
      [-0.12, 4.32, 0.76, 0.82, 0.52, 0.76, canopy[1]],
    ];
    puffs.forEach(([px, py, pz, rx, ry, rz, col], idx) => {
      canopyPuff(
        tx + side * (px + (rand() - 0.5) * 0.14) * scale,
        0.06 + (py + (rand() - 0.5) * 0.1) * scale,
        tz + (pz + (rand() - 0.5) * 0.14) * scale,
        rx * scale * (0.92 + form * 0.14),
        ry * scale * (0.94 + rand() * 0.1),
        rz * scale * (0.92 + form * 0.14),
        col,
        idx * 0.85 + rand() * 2,
      );
    });
    // Delicate hanging eucalyptus leaf sprigs beneath the crown.
    for (let i = 0; i < 32; i++) {
      const a = (i * 2 * PI) / 24 + rand() * 0.3;
      const rad = (0.65 + rand() * 1.15) * scale;
      const lx = tx + side * (0.3 * scale + cos(a) * rad);
      const ly = (2.8 + rand() * 0.9) * scale;
      const lz = tz + sin(a) * rad * 0.88;
      const len = (0.35 + rand() * 0.42) * scale;
      const root = [lx, ly, lz];
      const tip = [lx + (rand() - 0.5) * 0.24, ly - len, lz + 0.08];
      const fold = [lx + (rand() - 0.5) * 0.12, ly - len * 0.5, lz + 0.05];
      const paint = canopy[i % 4];
      for (const s of [-1, 1]) {
        const edge = [fold[0] + s * 0.095, fold[1], fold[2] - 0.06];
        tri(root, fold, edge, paint, 0.86 + s * 0.08);
        tri(tip, fold, edge, paint, 0.94 + s * 0.08);
      }
    }
    // Small grass tuft & pebble hugging the tree roots.
    for (let k = 0; k < 7; k++) {
      const a = k * 0.9 + rand();
      const gx = tx + cos(a) * 0.72 * scale;
      const gz = tz + sin(a) * 0.62 * scale;
      const gh = 0.22 + rand() * 0.26;
      tri(
        [gx - 0.04, 0.045, gz],
        [gx + 0.04, 0.045, gz],
        [gx + cos(a) * 0.14, 0.045 + gh, gz + sin(a) * 0.14],
        canopy[k % 3],
        0.94,
      );
    }
  }

  const signatureCamp = isSignatureCamp(layout.key, layout.radius);

  // Render layout.trees with lush Ghost Gum proportions (skipping hero habitat footprints & foreground camera sightline!).
  for (const tree of layout.trees) {
    if (
      signatureCamp &&
      ((tree.z > 3.6 && Math.abs(tree.x) < 9.6) ||
        Math.hypot(tree.x - 8.55, tree.z + 3.95) < 4.4 ||
        Math.hypot(tree.x - 7.75, tree.z - 3.65) < 5.4 ||
        Math.hypot(tree.x + 8.15, tree.z - 4.15) < 4.2 ||
        Math.hypot(tree.x + 8.2, tree.z + 1.95) < 3.4 ||
        Math.hypot(tree.x - 0.45, tree.z + 6.35) < 3.0)
    ) {
      continue;
    }
    if (!signatureCamp && (Math.abs(tree.x) > tile.x / 2 - 3.4 || Math.abs(tree.z) > tile.z / 2 - 3.0)) {
      continue;
    }
    const rand = detailRandom(tree);
    const { props } = tree;
    const side = props.turn < 0.5 ? 1 : -1;
    const scale = 0.96 + props.height * 0.36;
    gumTree(tree.x, tree.z, scale, side, props.tone, props.form, rand);
  }

  // Render layout.grass tufts & wildflowers.
  function grassCluster(x: number, z: number, form: number, tone: number, rand: () => number, blades = 20) {
    for (let j = 0; j < blades; j++) {
      const u = x + (rand() - 0.5) * 0.76,
        v = z + (rand() - 0.5) * 0.62,
        h = 0.16 + rand() * 0.42;
      const tip = [u + rand() * 0.28 - 0.14, 0.046 + h, v + (rand() - 0.5) * 0.18];
      tri(
        [u - 0.048, 0.046, v],
        [u + 0.048, 0.046, v],
        tip,
        [0x6e8c3f, 0x4b6e35, 0x99ab48][j % 3],
        0.82 + rand() * 0.32,
      );
      if (form < 0.48 && j < 5) {
        const [p, q, r] = tip;
        const petal = (k: number) => [p + 0.062 * cos((k * PI) / 3), q + 0.072 * sin((k * PI) / 3), r];
        for (let n = 0; n < 6; n++)
          tri(petal(n), petal(n + 1), [p, q, r + 0.055], tone < 0.55 ? 0xf6cf52 : 0xe97e52, 0.95 + 0.14 * sin(n));
      }
    }
  }
  for (const plant of layout.grass) {
    if (
      signatureCamp &&
      (Math.hypot(plant.x + 8.15, plant.z - 4.15) < 3.4 || Math.hypot(plant.x - 7.75, plant.z - 3.65) < 4.4)
    ) {
      continue;
    }
    grassCluster(plant.x, plant.z, plant.props.form, plant.props.tone, detailRandom(plant), 16);
  }

  // --- COMPOSED OUTBACK SANCTUARY ARCHITECTURE & LANDSCAPE AMPHITHEATER ---
  // Deterministically seeded from layout.key (not the cache key), strictly collision-checked against all
  // seats, tents, trees, gear, logs, rocks, and bushes, and clamped well inside tile bounds.
  const envRand = campRandom('clearing-env:' + layout.key);
  const occupied = [
    layout.fire,
    ...layout.seats,
    ...layout.tents,
    ...layout.trees,
    ...layout.gear,
    ...layout.logs,
    ...layout.rocks,
    ...layout.bushes,
  ];
  function claim(x: number, z: number, w: number, d: number) {
    if (Math.abs(x) + w > tile.x / 2 - 0.6 || Math.abs(z) + d > tile.z / 2 - 0.6) return false;
    const area = { x, z, w, d };
    if (occupied.some((other) => intersects(area, other))) return false;
    occupied.push(area);
    return true;
  }

  const rim = Math.max(6.8, layout.radius + 2.55);
  const compactCamp = signatureCamp;

  // Helper: Broad, horizontal stratified Red Centre / Uluru sandstone escarpment plateau (crisp layered strata, zero green pancakes!).
  function sandstonePlateau(mx: number, mz: number, rx: number, rz: number, h: number, rot = 0) {
    const ca = cos(rot),
      sa = sin(rot);
    const off = (u: number, v: number): [number, number] => [mx + u * ca - v * sa, mz + u * sa + v * ca];
    // Lower broad terraced sandstone plinth.
    mesh(mx, 0.04, mz, rx, h * 0.42, rz, 0x8e4a35, [1.06, 0.98, 0.88], 7, rot);
    // Mid recessed red-ochre escarpment tier.
    const [m1x, m1z] = off(-rx * 0.08, -rz * 0.06);
    mesh(m1x, 0.04 + h * 0.36, m1z, rx * 0.82, h * 0.36, rz * 0.78, 0xb25c3d, [1.0, 0.94, 0.82], 7, rot + 0.14);
    // Sunlit flat-topped limestone-ochre plateau cap.
    const [m2x, m2z] = off(-rx * 0.14, -rz * 0.1);
    mesh(m2x, 0.04 + h * 0.68, m2z, rx * 0.62, h * 0.28, rz * 0.56, 0xce7b4d, [0.98, 0.9, 0.78], 6, rot + 0.25);
    // Stepped lower sandstone shoulder shelf.
    const [s1x, s1z] = off(rx * 0.56, rz * 0.22);
    mesh(s1x, 0.04, s1z, rx * 0.48, h * 0.44, rz * 0.5, 0xa25439, [1.04, 0.92, 0.76], 6, rot + 0.65);
    // Grounding talus scree boulders merging the escarpment smoothly into the meadow.
    const [b1x, b1z] = off(-rx * 0.58, rz * 0.54);
    mesh(b1x, 0.04, b1z, rx * 0.28, h * 0.22, rz * 0.28, 0x7c4534, [1.02, 0.86, 0.5], 6, rot + 0.9);
    const [b2x, b2z] = off(rx * 0.24, rz * 0.7);
    mesh(b2x, 0.04, b2z, rx * 0.2, h * 0.15, rz * 0.22, 0x9b5a3e, [1.0, 0.84, 0.46], 6, rot + 1.8);
  }

  // Helper: Lush, sculptural eucalyptus perimeter bush tucked cleanly against cliffs and tree bases.
  function bushClump(fx: number, fz: number, scale = 1, warmBloom = false, rot = 0) {
    canopyPuff(fx, 0.34 * scale, fz, 0.62 * scale, 0.32 * scale, 0.54 * scale, 0x3d6237, rot);
    canopyPuff(
      fx + 0.34 * scale,
      0.26 * scale,
      fz + 0.18 * scale,
      0.44 * scale,
      0.24 * scale,
      0.38 * scale,
      0x527a3f,
      rot + 1.1,
    );
    canopyPuff(
      fx - 0.26 * scale,
      0.42 * scale,
      fz - 0.16 * scale,
      0.38 * scale,
      0.22 * scale,
      0.34 * scale,
      0x668b44,
      rot + 2.3,
    );
    if (warmBloom) {
      for (let b = 0; b < 5; b++) {
        const a = rot + b * 1.25;
        const rad = (0.18 + (b % 2) * 0.18) * scale;
        mesh(
          fx + cos(a) * rad,
          (0.46 + (b % 2) * 0.1) * scale,
          fz + sin(a) * rad,
          0.08 * scale,
          0.075 * scale,
          0.08 * scale,
          b % 2 ? 0xf4cc4c : 0xe49844,
          [0.75, 1, 0.5],
          6,
        );
      }
    }
  }

  // 1. SPACIOUS SPECIES HABITATS & ARCHITECTURAL OUTBACK AMPHITHEATER (for flagship origin clearing):
  // Prioritizes sweeping landscape scale, clean negative space, real topographic relief, and iconic silhouettes.
  if (compactCamp) {
    // A. Huge, Serene Outback Billabong Lagoon (South-East, centered at (7.75, 3.65))!
    // Generous uninterrupted crystal-turquoise lake with river boulders, waterlilies, outer reeds & weathered timber jetty.
    const px = 7.75,
      pz = 3.65;
    claim(px, pz, 3.8, 2.8);
    // Smooth flat sandstone shore boulders along the far eastern bank (never crowding Mira's open swim lane!).
    mesh(px + 3.25, 0.04, pz - 0.72, 1.02, 0.52, 0.82, 0x9b5d44, [1.04, 0.9, 0.64], 8, 0.4);
    mesh(px + 2.75, 0.04, pz + 1.65, 0.76, 0.36, 0.64, 0x8a523c, [1.02, 0.86, 0.52], 7, 1.4);
    mesh(px + 1.85, 0.04, pz - 2.28, 0.72, 0.34, 0.58, 0xa8694a, [1.0, 0.85, 0.54], 7, 2.2);

    // Sleek Weathered Timber Landing Jetty extending cleanly over the south-east lagoon bank with reflecting mooring lantern.
    const jx = 9.25,
      jz = 4.65,
      jYaw = -0.82;
    const jFwdX = sin(jYaw),
      jFwdZ = -cos(jYaw);
    const jRgtX = cos(jYaw),
      jRgtZ = sin(jYaw);
    const jPt = (r: number, y: number, f: number): [number, number, number] => [
      jx + jRgtX * r + jFwdX * f,
      y,
      jz + jRgtZ * r + jFwdZ * f,
    ];
    for (const r of [-0.42, 0.42]) {
      for (const f of [-0.52, 0.5]) {
        const p = jPt(r, 0.04, f);
        box(p[0], p[1], p[2], 0.11, f > 0 ? 0.58 : 0.26, 0.11, 0x5c3c28, jYaw);
      }
    }
    for (let k = 0; k < 6; k++) {
      const p = jPt(0, 0.21, -0.54 + k * 0.215);
      box(p[0], p[1], p[2], 1.02, 0.05, 0.175, k % 2 ? 0x8f6241 : 0x7d5437, jYaw);
    }
    const jLan = jPt(-0.42, 0.62, 0.5);
    mesh(jLan[0], jLan[1], jLan[2], 0.078, 0.15, 0.078, 0xffd56c, [0.88, 1, 0.88], 8);
    mesh(jLan[0], jLan[1] + 0.15, jLan[2], 0.12, 0.048, 0.12, 0x3b3532, [1, 0.3], 8);

    // Floating lotus waterlilies nestled gently along the outer lagoon shore.
    const pads: [number, number, number, boolean, number][] = [
      [px + 2.15, pz + 0.48, 0.32, true, 0xf6c8d2],
      [px - 2.05, pz - 1.05, 0.28, false, 0xf6dce0],
      [px + 1.55, pz - 1.52, 0.27, true, 0xfcf2dc],
      [px - 1.85, pz + 1.35, 0.26, false, 0xf6dce0],
      [px + 0.48, pz + 1.88, 0.28, true, 0xf6c8d2],
      [px - 2.35, pz + 0.15, 0.24, true, 0xfcf2dc],
    ];
    for (const [lx, lz, lr, bloom, petalCol] of pads) {
      mesh(lx, 0.026, lz, lr, 0.018, lr * 0.92, 0x4c7c44, [1, 0.94], 9, lx);
      if (bloom) {
        mesh(lx, 0.048, lz, 0.115, 0.08, 0.115, petalCol, [0.85, 1, 0.38], 7, lz);
        mesh(lx, 0.095, lz, 0.052, 0.038, 0.052, 0xf6cf55, [1, 0.5], 6, 0);
      }
    }
    // Slender lakeside reeds & velvet cattails framing the far eastern shoreline cleanly.
    const reedClusters: [number, number][] = [
      [px + 3.05, pz + 0.32],
      [px + 2.35, pz - 1.92],
      [px + 3.25, pz + 1.95],
      [px - 2.75, pz + 1.55],
    ];
    for (const [rx, rz] of reedClusters) {
      for (let k = 0; k < 5; k++) {
        const ox = rx + (k - 2) * 0.12;
        const oz = rz + ((k % 2) - 0.5) * 0.16;
        const rh = 0.78 + (k % 3) * 0.22;
        strut([ox, 0.03, oz], [ox + (k - 2) * 0.04, rh, oz - 0.05], 0.018, k % 2 ? 0x4b7038 : 0x628542);
        if (k === 1 || k === 3) {
          mesh(ox + (k - 2) * 0.038, rh - 0.15, oz - 0.048, 0.036, 0.15, 0.036, 0x6b3e28, [0.85, 1, 0.85], 6);
        }
      }
    }

    // B. Moth's Monumental Hero Ghost Gum Tree at (8.55, -3.95):
    // Towering 7-unit pale-bark eucalyptus with a broad billowing Ghibli crown high above Moth's lookout bough!
    const mx = 8.55,
      mz = -3.95;
    claim(mx, mz, 2.9, 2.7);
    for (let r = 0; r < 4; r++) {
      const a = (r * PI) / 2 + 0.42;
      strut(
        [mx + cos(a) * 0.22, 0.52, mz + sin(a) * 0.22],
        [mx + cos(a) * 1.02, 0.042, mz + sin(a) * 0.92],
        0.16,
        0x9b7054,
      );
    }
    mesh(mx + 0.68, 0.042, mz + 0.52, 0.34, 0.18, 0.28, 0x8a6958, [1, 0.72], 6, 0.4);
    const trunkPts: [number, number, number, number][] = [
      [0, 0, 0, 0.56],
      [0.2, 1.55, -0.08, 0.4],
      [0.52, 3.25, -0.12, 0.3],
      [0.95, 4.85, -0.1, 0.21],
      [1.38, 6.45, -0.05, 0.12],
    ];
    const tRings = trunkPts.map(([lx, ly, lz, rad]) =>
      Array.from({ length: 10 }, (_, i) => {
        const a = (i * 2 * PI) / 10;
        return [mx + lx + rad * cos(a), 0.06 + ly, mz + lz + rad * sin(a)];
      }),
    );
    tRings.slice(1).forEach((ring, k) => {
      const prev = tRings[k];
      const segCol = k === 0 ? 0x9b7054 : 0xdcc5aa;
      ring.forEach((p, i) => {
        const j = (i + 1) % 10;
        const l = 0.9 + 0.12 * cos((i * PI) / 5);
        tri(prev[i], prev[j], p, segCol, l);
        tri(prev[j], ring[j], p, segCol, l);
      });
    });
    // Monumental billowing Ghibli eucalyptus crown soaring high above Moth!
    canopyPuff(mx + 1.45, 6.45, mz - 0.22, 2.55, 1.15, 2.2, 0x567c40, 0.3);
    canopyPuff(mx + 3.05, 5.88, mz - 0.45, 2.05, 1.02, 1.82, 0x7ea04a, 1.4);
    canopyPuff(mx - 0.05, 6.02, mz - 0.58, 1.88, 0.94, 1.66, 0x3b6036, 2.5);
    canopyPuff(mx + 1.25, 7.28, mz - 0.3, 1.72, 0.88, 1.52, 0x89aa50, 3.6);
    canopyPuff(mx + 2.38, 6.85, mz + 0.45, 1.48, 0.78, 1.34, 0x6a8e43, 4.7);
    // Warm hanging brass lookout lantern suspended from an upper east limb.
    strut([mx + 0.52, 3.35, mz - 0.05], [mx + 1.42, 3.58, mz + 0.62], 0.06, 0xc0a48a);
    strut([mx + 1.32, 3.54, mz + 0.55], [mx + 1.32, 3.18, mz + 0.55], 0.015, 0x3b2c27);
    mesh(mx + 1.32, 2.98, mz + 0.55, 0.095, 0.19, 0.095, 0xffd56c, [0.88, 1, 0.88], 8);
    mesh(mx + 1.32, 3.17, mz + 0.55, 0.145, 0.056, 0.145, 0x3b3532, [1, 0.3], 8);
    // Smooth sculpted pale Ghost Gum lookout bough extending seamlessly under Moth's scaled talons (y ~ 1.82)!
    const boughPts: [number, number, number, number][] = [
      [mx + 0.08, 1.78, mz - 0.04, 0.26],
      [mx - 0.56, 1.82, mz + 0.26, 0.2],
      [campHabitats.Moth.x + 0.72, 1.84, campHabitats.Moth.z - 0.34, 0.16],
      [campHabitats.Moth.x + 0.04, 1.82, campHabitats.Moth.z - 0.02, 0.135],
      [campHabitats.Moth.x - 0.48, 1.77, campHabitats.Moth.z + 0.22, 0.098],
      [campHabitats.Moth.x - 0.88, 1.66, campHabitats.Moth.z + 0.4, 0.048],
    ];
    const bRings = boughPts.map(([bxp, byp, bzp, rad]) =>
      Array.from({ length: 8 }, (_, i) => {
        const a = (i * 2 * PI) / 8;
        return [bxp + rad * 0.45 * cos(a), byp + rad * sin(a), bzp + rad * 0.88 * cos(a)];
      }),
    );
    bRings.slice(1).forEach((ring, k) => {
      const prev = bRings[k];
      const segCol = k === 0 ? 0xbfa388 : 0xdcc5aa;
      ring.forEach((p, i) => {
        const j = (i + 1) % 8;
        const l = 0.88 + 0.14 * sin((i * PI) / 4);
        tri(prev[i], prev[j], p, segCol, l);
        tri(prev[j], ring[j], p, segCol, l);
      });
    });
    const twigTip = [campHabitats.Moth.x - 0.84, 1.96, campHabitats.Moth.z + 0.08];
    strut([campHabitats.Moth.x - 0.52, 1.78, campHabitats.Moth.z + 0.24], twigTip, 0.036, 0xbfa084);
    canopyPuff(twigTip[0] - 0.04, twigTip[1] + 0.06, twigTip[2], 0.26, 0.15, 0.22, 0x628645, 0.7);
    canopyPuff(twigTip[0] + 0.14, twigTip[1] - 0.02, twigTip[2] + 0.14, 0.2, 0.12, 0.18, 0x7ea04d, 1.8);

    // C. Tuck's Grand Hillside Burrow Sanctuary at (-8.15, 4.15)!
    const bx = -8.15,
      bz = 4.15;
    claim(bx, bz, 2.6, 2.3);
    claim(campHabitats.Tuck.x, campHabitats.Tuck.z, 0.85, 0.85);
    mesh(bx, 0.04, bz, 2.28, 1.18, 1.94, 0x9b583d, [1.06, 0.96, 0.84, 0.64, 0.42], 14, 0.22);
    mesh(bx - 1.05, 0.04, bz - 0.54, 1.42, 0.88, 1.24, 0x8b4e38, [1.04, 0.92, 0.72, 0.36], 10, 0.8);
    mesh(bx + 0.04, 1.04, bz - 0.04, 1.72, 0.62, 1.46, 0x4e7339, [1.02, 0.88, 0.58, 0.2], 14, 0.22);
    mesh(bx - 0.78, 0.76, bz - 0.42, 1.08, 0.38, 0.94, 0x5c8040, [1.0, 0.74, 0.24], 10, 1.1);
    // Stacked river-stone hobbit chimney rising from the grassy ridge (subtle smoke rises in campEffects!).
    mesh(bx - 0.4, 1.42, bz - 0.2, 0.27, 0.34, 0.27, 0x7e6456, [1.08, 0.94], 8, 0.2);
    mesh(bx - 0.4, 1.74, bz - 0.2, 0.24, 0.24, 0.24, 0x8d705e, [1.0, 0.92], 8, 0.6);
    mesh(bx - 0.4, 1.96, bz - 0.2, 0.29, 0.095, 0.29, 0x675147, [0.95, 1.06, 0.88], 8, 0.3);
    mesh(bx - 1.65, 0.04, bz + 0.82, 0.66, 0.48, 0.56, 0xa86446, [1, 0.86, 0.48], 7, 0.6);
    mesh(bx + 1.18, 0.04, bz - 1.22, 0.58, 0.42, 0.5, 0x8e543e, [1, 0.84, 0.46], 7, 1.5);
    const bYaw = 0.68;
    const bFwdX = sin(bYaw),
      bFwdZ = cos(bYaw);
    const bRgtX = cos(bYaw),
      bRgtZ = -sin(bYaw);
    const bPt = (r: number, y: number, f: number): [number, number, number] => [
      bx + bRgtX * r + bFwdX * f,
      y,
      bz + bRgtZ * r + bFwdZ * f,
    ];
    const tVoid = bPt(0, 0.045, 1.68);
    box(tVoid[0], tVoid[1], tVoid[2], 0.86, 0.82, 0.28, 0x1c1310, bYaw);
    const tGlow = bPt(0, 0.08, 1.74);
    box(tGlow[0], tGlow[1], tGlow[2], 0.58, 0.56, 0.08, 0xc87f38, bYaw);
    const postL = bPt(-0.48, 0.045, 1.78);
    const postR = bPt(0.48, 0.045, 1.78);
    const lintel = bPt(0, 0.865, 1.78);
    box(postL[0], postL[1], postL[2], 0.16, 0.82, 0.19, 0x623d28, bYaw);
    box(postR[0], postR[1], postR[2], 0.16, 0.82, 0.19, 0x623d28, bYaw);
    box(lintel[0], lintel[1], lintel[2], 1.26, 0.16, 0.24, 0x7c5034, bYaw);
    const winP = [bx - 0.68, 0.62, bz + 1.58];
    box(winP[0], winP[1] - 0.15, winP[2], 0.38, 0.36, 0.14, 0x5e3b26, -0.35);
    box(winP[0] - 0.02, winP[1] - 0.1, winP[2] + 0.05, 0.26, 0.25, 0.06, 0xffd56c, -0.35);
    const lan = bPt(-0.86, 0.044, 1.84);
    mesh(lan[0], lan[1], lan[2], 0.19, 0.095, 0.18, 0x7a6357, [1, 0.86], 7, 0.4);
    mesh(lan[0], 0.14, lan[2], 0.105, 0.036, 0.105, 0x3b3532, [1, 0.9], 8);
    mesh(lan[0], 0.178, lan[2], 0.08, 0.165, 0.08, 0xffd56c, [0.9, 1, 0.9], 8);
    mesh(lan[0], 0.345, lan[2], 0.13, 0.055, 0.13, 0x3c4145, [1, 0.3], 8);

    // D. Pip's Clean Sunlit Artist Nook (West, (-8.75, -2.25))!
    const ex = campHabitats.Pip.faceX,
      ez = campHabitats.Pip.faceZ;
    claim(ex, ez, 1.2, 1.2);
    claim(campHabitats.Pip.x, campHabitats.Pip.z, 0.8, 0.8);
    const eYaw = Math.atan2(campHabitats.Pip.x - ex, campHabitats.Pip.z - ez);
    const fwdX = sin(eYaw),
      fwdZ = cos(eYaw);
    const rgtX = cos(eYaw),
      rgtZ = -sin(eYaw);
    const ePt = (r: number, y: number, f: number): [number, number, number] => [
      ex + rgtX * r + fwdX * f,
      y,
      ez + rgtZ * r + fwdZ * f,
    ];
    strut(ePt(-0.36, 0.045, -0.05), ePt(-0.02, 1.68, -0.18), 0.032, 0x72492f);
    strut(ePt(0.36, 0.045, -0.05), ePt(0.02, 1.68, -0.18), 0.032, 0x72492f);
    strut(ePt(0, 1.68, -0.18), ePt(0, 0.045, -0.68), 0.03, 0x5a3722);
    strut(ePt(-0.28, 0.48, -0.07), ePt(0.28, 0.48, -0.07), 0.024, 0x623d26);
    const ledge = ePt(0, 0.64, 0.035);
    box(ledge[0], ledge[1], ledge[2], 0.88, 0.052, 0.12, 0x7d5135, eYaw);
    const framePos = ePt(0, 0.692, 0.018);
    box(framePos[0], framePos[1], framePos[2], 0.8, 0.68, 0.038, 0x5c3a24, eYaw);
    const cBase = ePt(0, 0.726, 0.046);
    box(cBase[0], cBase[1], cBase[2], 0.72, 0.61, 0.018, 0xf2e6ce, eYaw);
    const artSky = ePt(0, 1.03, 0.064);
    const artHill = ePt(0, 0.76, 0.064);
    const artSun = ePt(-0.18, 1.13, 0.078);
    const artGum = ePt(0.16, 0.89, 0.078);
    box(artSky[0], artSky[1], artSky[2], 0.64, 0.27, 0.014, 0x73a6b8, eYaw);
    box(artHill[0], artHill[1], artHill[2], 0.64, 0.275, 0.014, 0xc97344, eYaw);
    box(artSun[0], artSun[1], artSun[2], 0.11, 0.11, 0.012, 0xf6cf55, eYaw);
    box(artGum[0], artGum[1], artGum[2], 0.13, 0.16, 0.012, 0x4e733b, eYaw);
    const st = ePt(-0.76, 0, 0.06);
    mesh(st[0], 0.044, st[2], 0.22, 0.34, 0.2, 0x6b412a, [1.05, 0.94], 8);
    mesh(st[0], 0.385, st[2], 0.19, 0.024, 0.18, 0xe4bd8c, [1, 0.96], 8);
    mesh(st[0] - 0.055, 0.412, st[2] - 0.02, 0.048, 0.07, 0.048, 0x4ca2a8, [1, 1], 7);
    mesh(st[0] + 0.055, 0.412, st[2] + 0.035, 0.046, 0.064, 0.046, 0xf1bd49, [1, 1], 7);

    // E. Po's Clean Expedition Field Map Table (North, (0.45, -6.35)), open escarpment view behind!
    const tx = campHabitats.Po.faceX,
      tz = campHabitats.Po.faceZ;
    claim(tx, tz, 1.25, 0.95);
    for (const sx of [-0.62, 0.62]) {
      for (const sz of [-0.34, 0.34]) {
        box(tx + sx, 0.045, tz + sz, 0.1, 0.68, 0.1, 0x5c3c28);
      }
      box(tx + sx, 0.22, tz, 0.06, 0.06, 0.62, 0x4e3221);
    }
    box(tx, 0.22, tz - 0.34, 1.18, 0.06, 0.06, 0x4e3221);
    box(tx, 0.72, tz, 1.54, 0.085, 0.94, 0x9b6b46);
    box(tx - 0.15, 0.816, tz + 0.04, 0.78, 0.022, 0.54, 0xebdec4, 0.08);
    box(tx - 0.15, 0.844, tz + 0.04, 0.5, 0.016, 0.32, 0x6d8c56, 0.08);
    mesh(tx - 0.24, 0.864, tz - 0.02, 0.036, 0.075, 0.036, 0xe06848, [0.4, 1, 0.5], 6);
    mesh(tx - 0.04, 0.864, tz + 0.08, 0.036, 0.075, 0.036, 0xf6cf55, [0.4, 1, 0.5], 6);
    box(tx + 0.4, 0.812, tz + 0.18, 0.26, 0.06, 0.2, 0x8d4a36, -0.18);
    mesh(tx + 0.48, 0.812, tz - 0.16, 0.11, 0.04, 0.11, 0x3b3532, [1, 0.9], 8);
    mesh(tx + 0.48, 0.854, tz - 0.16, 0.082, 0.17, 0.082, 0xffd56c, [0.9, 1, 0.9], 8);
    mesh(tx + 0.48, 1.026, tz - 0.16, 0.135, 0.055, 0.135, 0x3c4145, [1, 0.3], 8);
    const spX = tx - 1.32,
      spZ = tz - 0.1;
    for (let k = 0; k < 3; k++) {
      const a = (k * 2 * PI) / 3 + 0.3;
      strut([spX + cos(a) * 0.24, 0.045, spZ + sin(a) * 0.24], [spX, 0.94, spZ], 0.022, 0x5c3c28);
    }
    strut([spX - 0.22, 0.88, spZ - 0.16], [spX + 0.24, 1.12, spZ + 0.18], 0.058, 0xd4a44a);
    mesh(spX + 0.24, 1.12, spZ + 0.18, 0.072, 0.072, 0.072, 0x4e6c78, [1, 0.85], 8);

    // F. High, Airy Overhead Festoon String-Light Arch curving cleanly behind Po (never crossing the tent!).
    for (const [fx, fz, fh] of [
      [-1.45, -6.55, 2.94],
      [2.65, -6.75, 2.84],
    ] as const) {
      box(fx, 0.044, fz, 0.11, fh, 0.11, 0x5c3c28);
      mesh(fx, 0.044, fz, 0.22, 0.12, 0.22, 0x7b6356, [1, 0.78], 7, 0.5);
    }
    for (const span of campFestoonSpans) {
      const segs = 14;
      let prevP: [number, number, number] | null = null;
      for (let s = 0; s <= segs; s++) {
        const u = s / segs;
        const p: [number, number, number] = [
          span.a[0] + (span.b[0] - span.a[0]) * u,
          span.a[1] + (span.b[1] - span.a[1]) * u - sin(u * PI) * span.sag,
          span.a[2] + (span.b[2] - span.a[2]) * u,
        ];
        if (prevP) strut(prevP, p, 0.013, 0x382a24);
        prevP = p;
      }
    }

    // G. Sweeping Outer-Horizon Stratified Red-Ochre Sandstone Escarpment Amphitheater & Towering Ghost Gum Forest Ring!
    // Pushed out to r = 12..16.5 across the full 36x34 sanctuary valley with natural N/S/E/W canyon passes linking adjacent workspace camps!
    const plateaus: [number, number, number, number, number, number][] = [
      [-13.6, -10.6, 3.8, 2.1, 2.75, 0.32],
      [-6.4, -14.0, 4.1, 2.2, 3.2, 0.14],
      [6.2, -13.8, 4.0, 2.1, 3.1, -0.18],
      [13.8, -8.4, 3.5, 2.0, 2.65, -0.52],
      [-14.6, -3.4, 3.0, 1.9, 2.2, 0.68],
      [14.5, 2.6, 2.9, 1.9, 2.1, -0.82],
      [-13.8, 9.2, 3.1, 1.9, 1.95, 1.15],
      [13.6, 10.4, 2.8, 1.8, 1.85, -1.2],
    ];
    for (const [mxp, mzp, rx, rz, mh, mrot] of plateaus) {
      const jx = (envRand() - 0.5) * 0.55;
      const jz = (envRand() - 0.5) * 0.45;
      const hs = 0.92 + envRand() * 0.18;
      if (claim(mxp + jx, mzp + jz, rx * 0.68, rz * 0.68)) {
        sandstonePlateau(mxp + jx, mzp + jz, rx, rz, mh * hs, mrot + (envRand() - 0.5) * 0.16);
      }
    }
    // Towering Ghost Gum eucalyptus forest ring wrapping the valley naturally (staggered well inside tile edges, zero flat-sliced canopies!).
    for (const [tx, tz, ts, tone, form] of [
      [-12.2, -6.4, 1.4, 0.25, 0.64],
      [-13.4, -11.6, 1.32, 0.52, 0.58],
      [-3.8, -11.6, 1.32, 0.62, 0.48],
      [3.8, -11.4, 1.36, 0.42, 0.56],
      [13.4, -11.2, 1.32, 0.66, 0.5],
      [12.8, -5.6, 1.32, 0.78, 0.42],
      [-13.2, 2.4, 1.26, 0.35, 0.72],
      [-13.6, 7.8, 1.24, 0.55, 0.58],
      [-12.4, 12.6, 1.26, 0.32, 0.54],
      [13.0, 12.2, 1.24, 0.62, 0.48],
      [13.6, -2.2, 1.22, 0.48, 0.6],
      [-4.2, 13.4, 1.16, 0.42, 0.56],
    ] as const) {
      if (claim(tx, tz, 1.4, 1.4))
        gumTree(tx, tz, ts * (0.94 + envRand() * 0.14), tx < 0 ? 1 : -1, tone, form, envRand);
    }
    // Restrained sculptural eucalyptus bushes tucked naturally against escarpment bases & forest edges.
    const rimBushes: [number, number, number, boolean, number][] = [
      [-10.8, -4.4, 1.18, false, 0.4],
      [-11.4, 1.2, 1.08, true, 1.6],
      [-2.4, -10.8, 1.14, false, 0.9],
      [3.6, -10.2, 1.1, true, 2.1],
      [11.4, -1.8, 1.12, false, 1.3],
      [11.8, 4.4, 1.06, true, 0.7],
      [-9.8, 7.4, 1.08, false, 2.4],
      [-1.6, 10.8, 1.04, true, 1.2],
      [4.8, 10.6, 1.02, false, 2.7],
    ];
    for (const [sx, sz, ss, warm, sr] of rimBushes) {
      if (claim(sx, sz, 0.82, 0.76)) bushClump(sx, sz, ss, warm, sr);
    }
  }

  // 2. Two warm rustic bush-timber lantern posts tucked gracefully on the wide valley perimeter.
  function lanternPost(lx: number, lz: number, dirX: number) {
    mesh(lx, 0.044, lz, 0.22, 0.13, 0.22, 0x7b6356, [1, 0.78], 7, 0.4);
    box(lx, 0.08, lz, 0.13, 1.96, 0.13, 0x5c3c29);
    strut([lx, 1.92, lz], [lx + dirX * 0.48, 2.06, lz], 0.045, 0x5c3c29);
    strut([lx, 1.58, lz], [lx + dirX * 0.28, 1.98, lz], 0.028, 0x4c3121);
    const gx = lx + dirX * 0.44;
    strut([gx, 2.05, lz], [gx, 1.88, lz], 0.014, 0x342925);
    mesh(gx, 1.68, lz, 0.1, 0.19, 0.1, 0xffd56c, [0.86, 1, 0.86], 8);
    mesh(gx, 1.87, lz, 0.15, 0.06, 0.15, 0x3b3532, [1, 0.3], 8);
    mesh(gx, 1.64, lz, 0.12, 0.04, 0.12, 0x3b3532, [1, 0.85], 8);
  }
  const lanternCandidates: [number, number][] = [
    [-9.65, 0.65],
    [5.85, -6.95],
    [-4.85, -7.85],
    [8.85, -0.45],
  ];
  let placedLanterns = 0;
  for (const [lx, lz] of lanternCandidates) {
    if (placedLanterns >= 2) break;
    if (claim(lx, lz, 0.38, 0.38)) {
      lanternPost(lx, lz, lx < 0 ? 1 : -1);
      placedLanterns++;
    }
  }

  // 3. Bespoke Architectural Archetypes for Remote Workspace Camps & Large Multi-Ring Camps:
  // Every remote workspace camp gets a distinct crafted silhouette (never a cookie-cutter clone!).
  if (!compactCamp) {
    const archRand = campRandom('arch:' + layout.key);
    const archetype = Math.floor(archRand() * 4);

    // If this remote camp has 2 tents, string an authentic sagging timber-supported festoon cord directly between them.
    const remoteFestoons = campFestoonsFor(layout);
    for (const span of remoteFestoons) {
      // Wooden pole finials rising subtly from each tent apex to anchor the cord cleanly.
      for (const end of [span.a, span.b]) {
        strut([end[0], 0.05, end[2]], [end[0], end[1] + 0.08, end[2]], 0.042, 0x5c3c28);
      }
      let prevP: number[] | null = null;
      for (let i = 0; i <= 12; i++) {
        const t = i / 12;
        const p = [
          span.a[0] + (span.b[0] - span.a[0]) * t,
          span.a[1] + (span.b[1] - span.a[1]) * t - Math.sin(t * PI) * span.sag,
          span.a[2] + (span.b[2] - span.a[2]) * t,
        ];
        if (prevP) strut(prevP, p, 0.013, 0x382a24);
        prevP = p;
      }
    }

    if (archetype === 0) {
      // ARCHETYPE 0: Timber Field Outpost (raised timber surveyor deck + canvas shade pergola + map table + supply crates).
      const deckCandidates: [number, number][] = [
        [5.9, -4.6],
        [-5.8, -4.4],
        [6.2, 2.6],
      ];
      for (const [dx, dz] of deckCandidates) {
        if (claim(dx, dz, 1.85, 1.45)) {
          // Weathered timber plank deck platform.
          for (let p = -2; p <= 2; p++) {
            box(dx, 0.05, dz + p * 0.42, 3.1, 0.09, 0.36, p % 2 ? 0x8b6140 : 0x7c5436);
          }
          // Four slender gum-timber pergola posts + pitched woven canvas gable shade canopy.
          const postH = 2.04;
          for (const sx of [-1.35, 1.35]) {
            for (const sz of [-0.95, 0.95]) {
              strut([dx + sx, 0.12, dz + sz], [dx + sx, postH, dz + sz], 0.055, 0x5c3c28);
            }
          }
          // Ridge beam + pitched double-slope canvas awning (natural ochre-linen gable instead of flat slab).
          const ridgeY = postH + 0.42;
          strut([dx - 1.48, ridgeY, dz], [dx + 1.48, ridgeY, dz], 0.05, 0x5c3c28);
          const eaveL = [dx - 1.52, postH - 0.02, dz - 1.12];
          const eaveR = [dx + 1.52, postH - 0.02, dz - 1.12];
          const frontL = [dx - 1.52, postH - 0.02, dz + 1.12];
          const frontR = [dx + 1.52, postH - 0.02, dz + 1.12];
          const midL = [dx - 1.52, ridgeY, dz];
          const midR = [dx + 1.52, ridgeY, dz];
          tri(eaveL, eaveR, midR, 0xc77d48, 0.94);
          tri(eaveL, midR, midL, 0xc77d48, 0.94);
          tri(midL, midR, frontR, 0xdfd0b4, 1.04);
          tri(midL, frontR, frontL, 0xdfd0b4, 1.04);
          // Canvas gable trim valance on front eave.
          box(dx, postH - 0.1, dz + 1.08, 3.0, 0.12, 0.05, 0xb86d42);
          // Drafting table + blueprint chart + warm brass lantern underneath.
          box(dx - 0.2, 0.72, dz, 1.45, 0.08, 0.88, 0x9b6b46);
          for (const lx of [-0.78, 0.38]) {
            for (const lz of [-0.34, 0.34]) box(dx + lx, 0.12, dz + lz, 0.09, 0.62, 0.09, 0x563825);
          }
          box(dx - 0.32, 0.81, dz + 0.02, 0.78, 0.02, 0.54, 0xf2e7cf, 0.06);
          box(dx - 0.32, 0.83, dz + 0.02, 0.48, 0.012, 0.32, 0x62804c, 0.06);
          mesh(dx + 0.36, 0.84, dz - 0.18, 0.085, 0.17, 0.085, 0xffd56c, [0.9, 1, 0.9], 8);
          // Stacked timber supply crates at the edge of the deck.
          box(dx + 1.05, 0.14, dz + 0.45, 0.56, 0.46, 0.52, 0x94643f, 0.12);
          box(dx + 1.02, 0.6, dz + 0.42, 0.4, 0.34, 0.38, 0x7b5234, -0.22);
          break;
        }
      }
    } else if (archetype === 1) {
      // ARCHETYPE 1: Creekside Stone-Ring Camp (curved warm sandstone sitting stones + timber duckboard + bush water cask).
      for (let i = 0; i < 6; i++) {
        const a = 0.35 + i * 0.52;
        const sx = cos(a) * (layout.radius + 1.75);
        const sz = sin(a) * (layout.radius + 1.55);
        if (Math.abs(sx) < 15 && Math.abs(sz) < 14 && claim(sx, sz, 0.62, 0.52)) {
          mesh(sx, 0.044, sz, 0.58, 0.28, 0.42, i % 2 ? 0xa36446 : 0x8f553c, [1.04, 0.96, 0.86], 7, a);
        }
      }
      // Weathered timber water cask + camp workbench + bush kettle rack.
      const caskCandidates: [number, number][] = [
        [-6.1, -3.4],
        [5.9, -3.8],
        [-5.8, 3.2],
      ];
      for (const [cx, cz] of caskCandidates) {
        if (claim(cx, cz, 1.15, 0.95)) {
          mesh(cx - 0.48, 0.045, cz, 0.44, 0.92, 0.44, 0x7d5133, [0.88, 1.04, 1.04, 0.88], 10);
          mesh(cx - 0.48, 0.28, cz, 0.46, 0.06, 0.46, 0x3f4348, [1, 1], 10);
          mesh(cx - 0.48, 0.72, cz, 0.46, 0.06, 0.46, 0x3f4348, [1, 1], 10);
          box(cx + 0.52, 0.66, cz + 0.1, 1.12, 0.08, 0.68, 0x996a44, -0.14);
          for (const lx of [0.06, 0.98]) {
            for (const lz of [-0.16, 0.36]) box(cx + lx, 0.045, cz + lz, 0.08, 0.62, 0.08, 0x5c3c28);
          }
          mesh(cx + 0.72, 0.76, cz + 0.05, 0.09, 0.18, 0.09, 0xffd56c, [0.9, 1, 0.9], 8);
          break;
        }
      }
    } else if (archetype === 2) {
      // ARCHETYPE 2: Red-Rock Canyon Overlook (sweeping curved sandstone bluff behind camp + timber lean-to desk + woven camp rug).
      const bluffCandidates: [number, number, number][] = [
        [-2.8, -10.4, 0.16],
        [3.4, -10.2, -0.22],
      ];
      for (const [bx, bz, brot] of bluffCandidates) {
        if (claim(bx, bz, 3.2, 1.85)) {
          sandstonePlateau(bx, bz, 4.1, 2.2, 2.85, brot);
        }
      }
      const deskCandidates: [number, number][] = [
        [5.2, -5.2],
        [-5.6, -4.8],
      ];
      for (const [tx, tz] of deskCandidates) {
        if (claim(tx, tz, 1.1, 0.9)) {
          // Woven warm ochre-terracotta rug under the field desk.
          box(tx, 0.046, tz + 0.15, 1.9, 0.025, 1.35, 0xb85e3c, 0.08);
          box(tx, 0.072, tz + 0.15, 1.62, 0.015, 1.08, 0xd8a868, 0.08);
          box(tx, 0.72, tz, 1.38, 0.085, 0.84, 0x8e603d);
          for (const sx of [-0.56, 0.56]) {
            for (const sz of [-0.32, 0.32]) box(tx + sx, 0.06, tz + sz, 0.1, 0.68, 0.1, 0x543724);
          }
          box(tx - 0.16, 0.81, tz + 0.02, 0.72, 0.02, 0.48, 0xebdec4, 0.08);
          mesh(tx + 0.42, 0.85, tz - 0.12, 0.085, 0.17, 0.085, 0xffd56c, [0.9, 1, 0.9], 8);
          break;
        }
      }
    } else {
      // ARCHETYPE 3: Expedition Base (tall timber pennant mast + split-firewood rack + field workbench + supply trunk).
      const mastCandidates: [number, number][] = [
        [-5.8, -5.6],
        [5.8, -5.4],
      ];
      for (const [mx, mz] of mastCandidates) {
        if (claim(mx, mz, 0.7, 0.7)) {
          mesh(mx, 0.044, mz, 0.36, 0.22, 0.36, 0x8f563d, [1.05, 0.86, 0.6], 7, 0.3);
          strut([mx, 0.12, mz], [mx, 3.65, mz], 0.055, 0x62412c);
          // Warm olive & ochre expedition swallowtail pennant fluttering gently.
          tri([mx, 3.55, mz], [mx + 1.25, 3.38, mz + 0.18], [mx, 3.05, mz], 0x5c7a3e, 1.04);
          tri([mx, 3.05, mz], [mx + 1.25, 3.38, mz + 0.18], [mx + 0.95, 2.98, mz + 0.14], 0xc97b42, 0.98);
          break;
        }
      }
      // Split-firewood shelter rack + trunk.
      const rackCandidates: [number, number][] = [
        [6.1, 2.2],
        [-6.2, 2.4],
        [5.4, -5.6],
      ];
      for (const [rx, rz] of rackCandidates) {
        if (claim(rx, rz, 1.05, 0.75)) {
          strut([rx - 0.72, 0.05, rz], [rx - 0.72, 1.12, rz], 0.05, 0x5a3a26);
          strut([rx + 0.72, 0.05, rz], [rx + 0.72, 1.12, rz], 0.05, 0x5a3a26);
          box(rx, 1.12, rz, 1.72, 0.07, 0.68, 0x7b5235);
          for (let row = 0; row < 2; row++) {
            for (let k = -2; k <= 2; k++) {
              box(rx + k * 0.24, 0.14 + row * 0.22, rz, 0.18, 0.18, 0.56, k % 2 ? 0x8c5d3a : 0x6f482c, 0.05 * k);
            }
          }
          break;
        }
      }
    }
  }

  // 4. Asymmetric, varied Outback landscape framing for remote workspace camps & large multi-ring camps:
  // Each workspace clearing leans into a distinct regional silhouette (escarpment-backed, wooded hollow, or open savannah rise!).
  if (!compactCamp) {
    const mood = envRand();
    const ridgeCount = mood < 0.38 ? 4 : mood < 0.72 ? 2 : 1;
    const phase = envRand() * PI * 2;
    for (let i = 0; i < ridgeCount; i++) {
      // Cluster ridges organically along one sweeping sector of the camp instead of an evenly-spaced clock ring!
      const a = phase + i * 0.72 + (envRand() - 0.5) * 0.38;
      if (sin(a) > 0.68 && Math.abs(cos(a)) < 0.5) continue;
      const rx = 2.4 + envRand() * 1.4;
      const rz = 1.5 + envRand() * 0.8;
      const distX = 10.6 + envRand() * 2.1;
      const distZ = 9.8 + envRand() * 2.1;
      const mx = cos(a) * distX;
      const mz = sin(a) * distZ;
      if (Math.abs(mx) + rx * 1.25 > tile.x / 2 - 0.5 || Math.abs(mz) + rz * 1.25 > tile.z / 2 - 0.5) continue;
      if (claim(mx, mz, rx * 0.72, rz * 0.72)) {
        sandstonePlateau(mx, mz, rx, rz, 1.85 + envRand() * 1.35, a + (envRand() - 0.5) * 0.45);
      }
    }
    // 1-2 natural Ghost Gum groves (clustered rather than evenly spaced around a ring!).
    const groveClusters = mood > 0.55 ? 2 : 1;
    const treeBase = phase + PI * 0.85;
    for (let g = 0; g < groveClusters; g++) {
      const ga = treeBase + g * 2.15 + (envRand() - 0.5) * 0.5;
      if (sin(ga) > 0.74 && Math.abs(cos(ga)) < 0.45) continue;
      const gcx = cos(ga) * Math.max(rim + 2.8, 10.2 + envRand() * 2.2);
      const gcz = sin(ga) * Math.max(rim + 2.4, 9.4 + envRand() * 2.0);
      const count = 2 + Math.floor(envRand() * 3);
      for (let t = 0; t < count; t++) {
        const ta = (t * 2 * PI) / count + envRand() * 0.7;
        const td = t === 0 ? 0 : 2.2 + envRand() * 1.6;
        const tx = gcx + cos(ta) * td;
        const tz = gcz + sin(ta) * td;
        if (Math.abs(tx) > tile.x / 2 - 3.8 || Math.abs(tz) > tile.z / 2 - 3.6) continue;
        if (claim(tx, tz, 1.45, 1.35)) {
          const sc = t === 0 ? 1.18 + envRand() * 0.24 : 0.78 + envRand() * 0.34;
          gumTree(tx, tz, sc, envRand() < 0.5 ? 1 : -1, envRand(), envRand(), envRand);
        }
      }
    }
    for (let i = 0; i < 5; i++) {
      const a = phase + i * 1.15 + envRand() * 0.45;
      const bx = cos(a) * (rim + 1.8 + envRand() * 2.2);
      const bz = sin(a) * (rim + 1.4 + envRand() * 2.0);
      if (Math.abs(bx) > tile.x / 2 - 1.5 || Math.abs(bz) > tile.z / 2 - 1.5) continue;
      if (claim(bx, bz, 0.85, 0.78)) {
        bushClump(bx, bz, 0.88 + envRand() * 0.32, envRand() < 0.48, envRand() * PI);
      }
    }
  }

  // 5. Restrained outer-rim meadow grass tufts (strictly outside the spacious central clearing & billabong!).
  const floraCount = 14;
  for (let i = 0; i < floraCount; i++) {
    const a = (i * 2 * PI) / floraCount + (envRand() - 0.5) * 0.24;
    const dist = rim * (1.28 + envRand() * 0.46);
    const fx = cos(a) * dist;
    const fz = sin(a) * dist;
    if (compactCamp && (Math.hypot(fx + 8.15, fz - 4.15) < 3.6 || Math.hypot(fx - 7.75, fz - 3.65) < 4.6)) {
      continue;
    }
    if (claim(fx, fz, 0.6, 0.5)) {
      grassCluster(fx, fz, envRand(), envRand(), envRand, 12);
    }
  }

  return new Float32Array(data);
}

export function sampleTrailPoint(ax: number, az: number, bx: number, bz: number, t: number) {
  const dx = bx - ax;
  const dz = bz - az;
  const len = Math.max(Math.hypot(dx, dz), 0.001);
  const px = -dz / len;
  const pz = dx / len;
  const sway = Math.sin(t * Math.PI) * Math.sin((ax + bx) * 0.07 + (az + bz) * 0.11) * 5.2;
  return {
    x: ax + dx * t + px * sway,
    z: az + dz * t + pz * sway,
  };
}

// Rustic Australian gum-timber bush footbridges automatically built wherever camp-to-camp trails cross the Outback river!
export function worldBridgesMesh(trails: readonly [number, number, number, number][]) {
  const data: number[] = [];
  const { sin, cos, PI } = Math;

  function tri(a: number[], b: number[], c: number[], paint: number, light: number) {
    const rgb = [16, 8, 0].map((n) => Math.min(1, (((paint >> n) & 255) * light) / 255));
    for (const p of [a, b, c]) data.push(p[0], p[1], p[2], ...rgb);
  }
  function boxRot(cx: number, cy: number, cz: number, w: number, h: number, d: number, rot: number, paint: number) {
    const hw = w / 2,
      hh = h / 2,
      hd = d / 2;
    const ca = cos(rot),
      sa = sin(rot);
    const v = (lx: number, ly: number, lz: number) => [cx + lx * ca - lz * sa, cy + ly, cz + lx * sa + lz * ca];
    const p = [
      v(-hw, -hh, -hd),
      v(hw, -hh, -hd),
      v(hw, -hh, hd),
      v(-hw, -hh, hd),
      v(-hw, hh, -hd),
      v(hw, hh, -hd),
      v(hw, hh, hd),
      v(-hw, hh, hd),
    ];
    const faces: [number, number, number, number, number][] = [
      [4, 5, 6, 7, 1.08],
      [0, 3, 2, 1, 0.72],
      [0, 1, 5, 4, 0.88],
      [2, 3, 7, 6, 0.94],
      [1, 2, 6, 5, 0.84],
      [3, 0, 4, 7, 0.98],
    ];
    for (const [i0, i1, i2, i3, L] of faces) {
      tri(p[i0], p[i1], p[i2], paint, L);
      tri(p[i0], p[i2], p[i3], paint, L);
    }
  }
  function post(px: number, py: number, pz: number, r: number, h: number, paint: number) {
    const segs = 6;
    const bottom = Array.from({ length: segs }, (_, i) => {
      const a = (i * 2 * PI) / segs;
      return [px + cos(a) * r, py, pz + sin(a) * r];
    });
    const top = Array.from({ length: segs }, (_, i) => {
      const a = (i * 2 * PI) / segs;
      return [px + cos(a) * r * 0.92, py + h, pz + sin(a) * r * 0.92];
    });
    for (let i = 0; i < segs; i++) {
      const j = (i + 1) % segs;
      const L = 0.86 + 0.14 * cos((i * 2 * PI) / segs);
      tri(bottom[i], bottom[j], top[j], paint, L);
      tri(bottom[i], top[j], top[i], paint, L);
      tri(top[i], top[j], [px, py + h + 0.04, pz], paint, 1.08);
    }
  }

  for (const [ax, az, bx, bz] of trails) {
    const steps = 48;
    let inWater = false;
    let enterT = 0;
    for (let i = 1; i <= steps; i++) {
      const t = i / steps;
      const pt = sampleTrailPoint(ax, az, bx, bz, t);
      const wet = outbackGeography(pt.x, pt.z).riverDist < 0.7;
      if (wet && !inWater) {
        inWater = true;
        enterT = Math.max(0.04, (i - 1) / steps);
      } else if ((!wet || i === steps) && inWater) {
        inWater = false;
        const exitT = Math.min(0.96, t);
        const midT = (enterT + exitT) * 0.5;
        const p0 = sampleTrailPoint(ax, az, bx, bz, enterT);
        const p1 = sampleTrailPoint(ax, az, bx, bz, exitT);
        const pm = sampleTrailPoint(ax, az, bx, bz, midT);
        const spanLen = Math.max(5.8, Math.min(13.5, Math.hypot(p1.x - p0.x, p1.z - p0.z) + 2.4));
        const rot = Math.atan2(p1.z - p0.z, p1.x - p0.x);
        const ca = cos(rot),
          sa = sin(rot);
        const bridgeW = 2.15;
        const deckY = 0.42;

        // Stone abutments anchoring each bank cleanly into the sandy shore.
        for (const end of [-1, 1]) {
          const ex = pm.x + end * (spanLen * 0.48) * ca;
          const ez = pm.z + end * (spanLen * 0.48) * sa;
          boxRot(ex, 0.22, ez, 1.15, 0.42, bridgeW + 0.48, rot, 0x8b6046);
        }

        // Twin longitudinal gum-timber stringer beams underneath the deck.
        for (const side of [-0.72, 0.72]) {
          const sx = pm.x - side * sa;
          const sz = pm.z + side * ca;
          boxRot(sx, deckY - 0.14, sz, spanLen, 0.2, 0.22, rot, 0x5d3d28);
        }

        // Gently arched weathered timber cross-planks with realistic slight wood-tone variation.
        const plankCount = Math.max(9, Math.round(spanLen * 1.85));
        for (let k = 0; k < plankCount; k++) {
          const u = plankCount > 1 ? k / (plankCount - 1) - 0.5 : 0;
          const arch = (1 - 4 * u * u) * 0.28;
          const along = u * (spanLen - 0.5);
          const px = pm.x + along * ca;
          const pz = pm.z + along * sa;
          const plankCol = k % 3 === 0 ? 0x9b6d46 : k % 2 === 0 ? 0x8a5d3a : 0x7c5334;
          boxRot(px, deckY + arch, pz, 0.36, 0.11, bridgeW, rot, plankCol);
        }

        // Side timber handrails & stanchion posts + warm brass guide lanterns at both bridge heads.
        const postStops = [-0.46, -0.16, 0.16, 0.46];
        for (const side of [-1, 1]) {
          const lat = side * (bridgeW * 0.48);
          // Continuous top rail
          boxRot(pm.x - lat * sa, deckY + 0.96, pm.z + lat * ca, spanLen * 0.94, 0.1, 0.11, rot, 0x6b472f);
          for (const u of postStops) {
            const arch = (1 - 4 * u * u) * 0.24;
            const along = u * (spanLen - 0.5);
            const px = pm.x + along * ca - lat * sa;
            const pz = pm.z + along * sa + lat * ca;
            const isEnd = Math.abs(u) > 0.4;
            post(px, 0.04, pz, isEnd ? 0.12 : 0.09, deckY + arch + (isEnd ? 1.16 : 0.96), 0x523421);
            if (isEnd) {
              // Warm glowing brass lantern cap at the 4 bridge corners (triggers emissive lamp bloom at dusk/night!).
              boxRot(px, deckY + arch + 1.24, pz, 0.24, 0.24, 0.24, rot, 0xffc94c);
            }
          }
        }
      }
    }
  }
  return new Float32Array(data);
}

// Endless macro-geography Australian Outback wilderness tile (36x34):
// driven by continuous world-space biome fields: winding riverbanks, sweeping connected Red Centre escarpment ranges,
// multi-scale Eucalyptus gallery groves & wide breathable golden Spinifex plains (zero uniform tile-wallpaper!).
export function outbackBushland(key: string, originX = 0, originZ = 0) {
  const layout = planCamp(key, true);
  const data = Array.from(campMesh(layout, false, true));
  const rand = campRandom('wild-outback:' + key);
  const { sin, cos, PI } = Math;

  function tri(a: number[], b: number[], c: number[], paint: number, light: number) {
    const rgb = [16, 8, 0].map((n) => Math.min(1, (((paint >> n) & 255) * light) / 255));
    for (const p of [a, b, c]) {
      data.push(p[0], p[1], p[2], ...rgb);
    }
  }
  function mesh(
    x: number,
    y: number,
    z: number,
    w: number,
    h: number,
    d: number,
    color: number,
    rings = [1, 1],
    n = 7,
    angle = 0,
  ) {
    let prev: number[][] | undefined;
    rings.forEach((r, k) => {
      const Y = y + (h * k) / (rings.length - 1),
        pts = Array.from({ length: n }, (_, j) => {
          const t = (j * 2 * PI) / n + angle;
          return [x + r * w * cos(t), Y, z + r * d * sin(t)];
        });
      if (prev)
        for (let j = 0; j < n; j++) {
          const i = (j + 1) % n,
            t = ((j + 0.5) * 2 * PI) / n + angle,
            L = 0.92 + 0.08 * sin(t) - 0.06 * cos(t) + 0.08 * (rings[k - 1] - r);
          tri(prev[j], prev[i], pts[i], color, L);
          tri(prev[j], pts[i], pts[j], color, L);
          if (k === rings.length - 1) tri(pts[j], pts[i], [x, Y, z], color, 1.04);
        }
      prev = pts;
    });
  }
  function puff(cx: number, cy: number, cz: number, rx: number, ry: number, rz: number, paint: number, rot: number) {
    const segs = 10;
    const rings = [
      { y: -0.72, r: 0.58 },
      { y: -0.18, r: 1.0 },
      { y: 0.44, r: 0.82 },
      { y: 0.86, r: 0.36 },
    ];
    const top = [cx, cy + ry, cz];
    const bottom = [cx, cy - ry * 0.82, cz];
    const ringPts = rings.map((ring) =>
      Array.from({ length: segs }, (_, i) => {
        const a = (i * 2 * PI) / segs + rot;
        const w = 1 + 0.07 * sin(a * 3 + rot);
        return [cx + cos(a) * rx * ring.r * w, cy + ry * ring.y, cz + sin(a) * rz * ring.r * w];
      }),
    );
    for (let i = 0; i < segs; i++) {
      const j = (i + 1) % segs;
      tri(bottom, ringPts[0][j], ringPts[0][i], paint, 0.82);
      for (let r = 0; r < ringPts.length - 1; r++) {
        const shade = 0.86 + r * 0.06;
        tri(ringPts[r][i], ringPts[r][j], ringPts[r + 1][j], paint, shade);
        tri(ringPts[r][i], ringPts[r + 1][j], ringPts[r + 1][i], paint, shade);
      }
      tri(ringPts[ringPts.length - 1][i], ringPts[ringPts.length - 1][j], top, paint, 1.08);
    }
  }
  function wildGum(tx: number, tz: number, sc: number, side: number, tone: number) {
    // 4 varied Australian eucalyptus palettes: silvery blue-gum, warm golden-olive, deep bushland jade & sun-baked mallee.
    const pal =
      tone < 0.28
        ? [0x3d6238, 0x5d8242, 0x87a64d]
        : tone < 0.56
          ? [0x35604d, 0x508467, 0x7da868]
          : tone < 0.8
            ? [0x4c6b36, 0x6f9243, 0xa2b856]
            : [0x4f6d4a, 0x769262, 0xa4b072];
    const pts: [number, number, number, number][] = [
      [0, 0, 0, 0.42],
      [0.24 * side, 1.65, -0.05, 0.26],
      [0.58 * side, 3.45, 0.06, 0.13],
    ];
    const rings = pts.map(([lx, ly, lz, rad]) =>
      Array.from({ length: 7 }, (_, i) => {
        const a = (i * 2 * PI) / 7;
        return [tx + lx * sc + rad * sc * cos(a), 0.04 + ly * sc, tz + lz * sc + rad * sc * sin(a)];
      }),
    );
    rings.slice(1).forEach((ring, k) => {
      const prev = rings[k];
      const col = k === 0 ? 0x9b7054 : 0xdcc5aa;
      ring.forEach((p, i) => {
        const j = (i + 1) % 7;
        tri(prev[i], prev[j], p, col, 0.94);
        tri(prev[j], ring[j], p, col, 0.94);
      });
    });
    puff(tx + 0.55 * side * sc, 4.15 * sc, tz, 1.72 * sc, 0.92 * sc, 1.52 * sc, pal[1], tone * 4);
    puff(tx - 0.82 * side * sc, 3.48 * sc, tz + 0.35 * sc, 1.34 * sc, 0.76 * sc, 1.2 * sc, pal[0], tone * 4 + 1.2);
    puff(tx + 1.42 * side * sc, 3.65 * sc, tz - 0.35 * sc, 1.24 * sc, 0.7 * sc, 1.12 * sc, pal[2], tone * 4 + 2.4);
    // Wide-crowned ancient gum variation so trees feel organic and storied rather than uniform lollipops!
    if (sc > 1.15) {
      puff(tx - 0.25 * side * sc, 4.78 * sc, tz - 0.38 * sc, 1.22 * sc, 0.68 * sc, 1.08 * sc, pal[2], tone * 4 + 3.6);
      puff(tx + 0.1 * side * sc, 3.25 * sc, tz + 0.95 * sc, 1.08 * sc, 0.58 * sc, 0.96 * sc, pal[0], tone * 4 + 4.8);
    }
  }
  function grassTree(gx: number, gz: number, sc: number, rot: number) {
    // Iconic Australian Xanthorrhoea (Grass Tree): blackened woody trunk, spiky chartreuse rosette & tall dark flower spear!
    mesh(gx, 0.04, gz, 0.24 * sc, 1.05 * sc, 0.24 * sc, 0x3b332d, [1.1, 0.95, 0.88], 6, rot);
    puff(gx, 1.18 * sc, gz, 0.96 * sc, 0.42 * sc, 0.92 * sc, 0x6f8e38, rot);
    puff(gx, 1.32 * sc, gz, 0.68 * sc, 0.34 * sc, 0.64 * sc, 0x99b346, rot + 1.1);
    mesh(gx, 1.25 * sc, gz, 0.05 * sc, 1.45 * sc, 0.05 * sc, 0x5c4a38, [1.0, 0.85, 0.6], 5, rot);
  }
  function termiteMound(tx: number, tz: number, sc: number, rot: number) {
    // Sculptural Red-Centre magnetic termite cathedral mound in ochre-terracotta earth.
    mesh(tx, 0.04, tz, 0.52 * sc, 1.45 * sc, 0.36 * sc, 0xa85538, [1.15, 0.88, 0.52, 0.18], 6, rot);
    mesh(
      tx + 0.34 * sc * cos(rot),
      0.04,
      tz + 0.34 * sc * sin(rot),
      0.34 * sc,
      0.95 * sc,
      0.26 * sc,
      0xbd6540,
      [1.1, 0.8, 0.35],
      6,
      rot + 0.4,
    );
  }
  function riverReeds(rx: number, rz: number, sc: number, rot: number) {
    // Lush riverbank sedge & reed tuft hugging the turquoise shoreline.
    for (let k = 0; k < 4; k++) {
      const a = rot + k * 1.55;
      const bx = rx + cos(a) * 0.38 * sc;
      const bz = rz + sin(a) * 0.38 * sc;
      mesh(
        bx,
        0.04,
        bz,
        0.11 * sc,
        (0.72 + (k % 2) * 0.28) * sc,
        0.11 * sc,
        k % 2 ? 0x3b6c46 : 0x5a8849,
        [1.0, 0.72, 0.18],
        5,
        a,
      );
    }
  }
  function escarpmentMassif(mx: number, mz: number, rx: number, rz: number, mh: number, rot: number) {
    // Sweeping multi-slab Red Centre Uluru sandstone ridge (broad flat-topped strata, never a round cupcake!).
    const ca = cos(rot),
      sa = sin(rot);
    const off = (u: number, v: number): [number, number] => [mx + u * ca - v * sa, mz + u * sa + v * ca];
    mesh(mx, 0.04, mz, rx, mh * 0.42, rz, 0x8a4733, [1.06, 0.98, 0.88], 7, rot);
    const [m1x, m1z] = off(-rx * 0.1, -rz * 0.06);
    mesh(m1x, 0.04 + mh * 0.36, m1z, rx * 0.82, mh * 0.36, rz * 0.78, 0xb05a3c, [1.0, 0.94, 0.82], 7, rot + 0.12);
    const [m2x, m2z] = off(-rx * 0.18, -rz * 0.1);
    mesh(m2x, 0.04 + mh * 0.68, m2z, rx * 0.58, mh * 0.28, rz * 0.54, 0xcf7a4c, [0.98, 0.9, 0.78], 6, rot + 0.22);
    // Elongated lower sandstone spur extending along the strike direction to create a true connected ridge line.
    const [s1x, s1z] = off(rx * 0.72, rz * 0.16);
    mesh(s1x, 0.04, s1z, rx * 0.62, mh * 0.48, rz * 0.64, 0x9e5137, [1.04, 0.92, 0.78], 6, rot + 0.18);
    const [b1x, b1z] = off(-rx * 0.64, rz * 0.46);
    mesh(b1x, 0.04, b1z, rx * 0.28, mh * 0.22, rz * 0.28, 0x7b4332, [1.02, 0.86, 0.5], 6, rot + 0.8);
  }
  function spinifexTussock(sx: number, sz: number, sc: number, rot: number) {
    // Low golden-olive Outback spinifex grass mound.
    puff(sx, 0.22 * sc, sz, 0.72 * sc, 0.22 * sc, 0.64 * sc, 0x8e8641, rot);
    puff(sx + 0.32 * sc, 0.18 * sc, sz - 0.14 * sc, 0.48 * sc, 0.18 * sc, 0.44 * sc, 0xa89b4a, rot + 1.4);
  }
  function fallenLog(lx: number, lz: number, len: number, rot: number) {
    // Solid continuous weathered gum timber log lying on the bushland floor (never beaded spheres!).
    const ca = cos(rot),
      sa = sin(rot);
    const hw = len * 0.5;
    const rad = 0.24;
    const segs = 6;
    const endRing = (u: number, rScale: number) =>
      Array.from({ length: segs }, (_, i) => {
        const a = (i * 2 * PI) / segs;
        const lat = cos(a) * rad * rScale;
        const y = 0.04 + rad * rScale * 0.85 + sin(a) * rad * rScale * 0.85;
        return [lx + u * ca - lat * sa, y, lz + u * sa + lat * ca];
      });
    const rA = endRing(-hw, 1.15);
    const rM = endRing(0, 1.0);
    const rB = endRing(hw, 0.82);
    for (let i = 0; i < segs; i++) {
      const j = (i + 1) % segs;
      tri(rA[i], rA[j], rM[j], 0x7d5a42, 0.96);
      tri(rA[i], rM[j], rM[i], 0x7d5a42, 0.96);
      tri(rM[i], rM[j], rB[j], 0x8b674c, 0.98);
      tri(rM[i], rB[j], rB[i], 0x8b674c, 0.98);
    }
    puff(lx - hw * 0.55 * ca, 0.22, lz - hw * 0.55 * sa, 0.42, 0.2, 0.36, 0x5c7f3b, rot);
  }

  const placed: { x: number; z: number; r: number }[] = [];
  function ok(x: number, z: number, r: number) {
    if (Math.abs(x) + r > tile.x / 2 - 1.0 || Math.abs(z) + r > tile.z / 2 - 1.0) return false;
    if (placed.some((p) => Math.hypot(p.x - x, p.z - z) < p.r + r)) return false;
    placed.push({ x, z, r });
    return true;
  }

  // Evaluate macro geography at 6 organic Poisson-jittered focal sites across the tile:
  // River channel -> stay clear & rim banks with boulders/reeds/gallery gums.
  // Red Ridge -> sweeping connected Uluru sandstone massifs (NOT isolated cupcake rocks!).
  // Gum Hollow -> tight multi-scale Eucalyptus groves (tall hero + medium + young sapling).
  // Spinifex Flat -> wide breathable negative space with golden tussocks & an occasional lone sculptural gum!
  const candidateAnchors = 6;
  for (let i = 0; i < candidateAnchors; i++) {
    const lx = (rand() - 0.5) * (tile.x - 6.4);
    const lz = (rand() - 0.5) * (tile.z - 6.0);
    const geo = outbackGeography(originX + lx, originZ + lz);

    // 1. Inside river water channel -> keep completely clear of land props!
    if (geo.riverDist < 1.1) continue;

    // 2. Sandy Riverbank Gallery Corridor -> smooth river boulders, lush reeds & towering creekside Ghost Gums!
    if (geo.riverDist < 6.8) {
      if (geo.riverDist < 3.4) {
        if (ok(lx, lz, 1.4)) {
          mesh(lx, 0.04, lz, 1.15, 0.48, 0.86, 0x8d634a, [1.05, 0.88, 0.56], 7, rand() * PI);
          riverReeds(lx + 0.78, lz - 0.26, 0.95 + rand() * 0.35, rand() * 5);
        }
      } else if (ok(lx, lz, 2.3)) {
        const sc = 1.24 + rand() * 0.44;
        wildGum(lx, lz, sc, rand() < 0.5 ? 1 : -1, rand() * 0.55);
        // Companion sapling tucked beside the river gum.
        const sx = lx + (rand() - 0.5) * 3.8;
        const sz = lz + (rand() - 0.5) * 3.4;
        if (outbackGeography(originX + sx, originZ + sz).riverDist > 2.2 && ok(sx, sz, 1.5)) {
          wildGum(sx, sz, 0.72 + rand() * 0.24, rand() < 0.5 ? 1 : -1, rand() * 0.55);
        }
      }
      continue;
    }

    // 3. Red Centre Sandstone Escarpment Zone -> connected elongated multi-slab Uluru ridges!
    if (geo.redRidge > 0.62) {
      if (rand() < 0.72) {
        const rx = 3.4 + rand() * 2.2;
        const rz = 1.7 + rand() * 0.9;
        const mh = 2.1 + rand() * 1.9;
        if (ok(lx, lz, Math.max(rx, rz) + 0.8)) {
          escarpmentMassif(lx, lz, rx, rz, mh, geo.ridgeAngle + (rand() - 0.5) * 0.28);
          // Occasional hardy scrub tucked into the sandstone talus.
          const bx = lx + (rand() - 0.5) * 3.6;
          const bz = lz + rz + 0.9;
          if (ok(bx, bz, 0.95)) spinifexTussock(bx, bz, 0.9 + rand() * 0.4, rand() * 5);
        }
      }
      continue;
    }

    // 4. Eucalyptus Gallery Forest Grove -> tight multi-scale 3-4 tree clusters (hero + flanking + sapling)!
    if (geo.groveField > 0.56) {
      const clusterSize = 2 + Math.floor(rand() * 3);
      for (let t = 0; t < clusterSize; t++) {
        const a = (t * 2 * PI) / clusterSize + rand() * 0.9;
        const dist = t === 0 ? 0 : 2.1 + rand() * 2.3;
        const tx = lx + cos(a) * dist;
        const tz = lz + sin(a) * dist;
        if (outbackGeography(originX + tx, originZ + tz).riverDist < 2.4) continue;
        if (ok(tx, tz, 1.85)) {
          const sc = t === 0 ? 1.28 + rand() * 0.36 : 0.72 + rand() * 0.46;
          wildGum(tx, tz, sc, rand() < 0.5 ? 1 : -1, rand());
        }
      }
      continue;
    }

    // 5. Open Golden Spinifex Savannah -> generous breathing room! Iconic Grass Trees, termite mounds, fallen logs & lone gums.
    const openRoll = rand();
    if (openRoll < 0.22 && ok(lx, lz, 2.2)) {
      wildGum(lx, lz, 1.08 + rand() * 0.45, rand() < 0.5 ? 1 : -1, 0.55 + rand() * 0.45);
    } else if (openRoll < 0.38 && ok(lx, lz, 1.2)) {
      grassTree(lx, lz, 0.92 + rand() * 0.45, rand() * PI);
    } else if (openRoll < 0.52 && ok(lx, lz, 1.1)) {
      termiteMound(lx, lz, 0.95 + rand() * 0.45, rand() * PI);
    } else if (openRoll < 0.66 && ok(lx, lz, 1.4)) {
      fallenLog(lx, lz, 2.4 + rand() * 1.4, rand() * PI);
    } else if (openRoll < 0.86 && ok(lx, lz, 1.0)) {
      spinifexTussock(lx, lz, 0.95 + rand() * 0.55, rand() * 5);
    }
  }

  // Light biome-aware ground details (river reeds, grass trees, spinifex tufts, eucalyptus bushes).
  const detailCount = 6 + Math.floor(rand() * 4);
  for (let s = 0; s < detailCount; s++) {
    const sx = (rand() - 0.5) * (tile.x - 3.6);
    const sz = (rand() - 0.5) * (tile.z - 3.6);
    const geo = outbackGeography(originX + sx, originZ + sz);
    if (geo.riverDist < 0.9) continue;
    if (!ok(sx, sz, 0.95)) continue;
    const sc = 0.8 + rand() * 0.5;
    if (geo.riverDist < 3.6) {
      riverReeds(sx, sz, sc, rand() * 5);
    } else if (geo.redRidge > 0.6) {
      if (s % 3 === 0) termiteMound(sx, sz, sc * 0.88, rand() * 4);
      else mesh(sx, 0.04, sz, 0.85 * sc, 0.42 * sc, 0.68 * sc, 0x9b5a3e, [1.04, 0.86, 0.5], 6, rand() * 4);
    } else if (geo.groveField > 0.52 || geo.riverDist < 8) {
      if (s % 4 === 0) grassTree(sx, sz, sc * 0.85, rand() * 5);
      else {
        puff(sx, 0.32 * sc, sz, 0.64 * sc, 0.34 * sc, 0.56 * sc, s % 2 ? 0x466d39 : 0x385e37, rand() * 5);
        puff(sx + 0.34 * sc, 0.24 * sc, sz + 0.18 * sc, 0.44 * sc, 0.22 * sc, 0.38 * sc, 0x628542, rand() * 5);
      }
    } else {
      spinifexTussock(sx, sz, sc, rand() * 5);
    }
  }

  return new Float32Array(data);
}

export const firelight = `precision highp float;
in vec3 rgb,pos,vNormal;
in float lamp;
uniform float time,dusk,stoke,campRadius,campStyle,campSeed;
uniform vec2 size;
uniform vec4 view;
uniform vec2 feet[${campCapacity}];
uniform int population;
uniform vec4 tents,trees;
uniform vec3 focusRing;
uniform bool actor,base;
uniform vec2 tileOrigin;
uniform vec2 campSites[12];
uniform int campCount;
uniform vec4 trailEdges[10];
uniform int trailCount;
uniform vec3 hoveredCamp;
out vec4 color;

float hash(vec2 p){
  vec3 h=fract(p.xyx*.1031);
  h+=dot(h,h.yzx+33.33);
  return fract((h.x+h.y)*h.z);
}
float noise2d(vec2 p){
  vec2 a=floor(p),u=smoothstep(0.,1.,fract(p));
  return mix(mix(hash(a),hash(a+vec2(1,0)),u.x),mix(hash(a+vec2(0,1)),hash(a+1.),u.x),u.y);
}
float fbm(vec2 p){
  return .55*noise2d(p) + .30*noise2d(p*2.13 + 7.4) + .15*noise2d(p*4.41 - 3.2);
}

// Painterly multi-biome Australian bushland terrain:
// lush sage/eucalyptus meadow with topographic contours, sunlit sandstone clearings, habitat footpaths & shimmering billabongs.
float segDist(vec2 p, vec2 a, vec2 b){
  vec2 ab = b - a;
  float h = clamp(dot(p - a, ab) / max(dot(ab, ab), .001), 0., 1.);
  return length(p - a - ab * h);
}

vec3 terrain(vec2 world, vec2 localPos, bool isBase, float nightAmt, float goldenAmt, out float waterMask){
  waterMask = 0.;
  float warp = fbm(world * .065 + 14.2);
  vec2 q = world + 2.8 * vec2(warp - .5, fbm(world * .075 - 6.8) - .5);
  float fine = 1. - smoothstep(.05, .28, 2. / (size.x * view.z));

  // Shared macro Australian Outback geography fields (continuous across all infinite tiles!).
  float u1 = world.x * .76 + world.y * .65;
  float v1 = -world.x * .65 + world.y * .76;
  float vRiver1 = 20.5 + 22.0 * sin(u1 * .019 + .55) + 9.5 * sin(u1 * .049 - 1.4) + 3.8 * cos(u1 * .092 + .4);
  float rw1 = 3.1 + 1.9 * sin(u1 * .031 + 1.5) + .85 * cos(u1 * .071 - .6);

  float u2 = world.x * .94 - world.y * .34;
  float v2 = world.x * .34 + world.y * .94;
  float vRiver2 = -74.0 + 19.0 * sin(u2 * .021 - .6) + 8.0 * cos(u2 * .052 + 1.1);
  float rw2 = 2.2 + 1.25 * sin(u2 * .039 - .9);

  float rd1 = abs(v1 - vRiver1) - rw1;
  float rd2 = abs(v2 - vRiver2) - rw2 + smoothstep(-1.5, 4.5, v1 - vRiver1) * 38.0;
  float hConf = max(0., 3.2 - abs(rd1 - rd2)) / 3.2;
  float riverDist = min(rd1, rd2) - hConf * hConf * .8 + (fbm(world * .14 + 3.1) - .5) * 2.4;

  float redRidge = .5 + .30 * sin(world.x * .021 - world.y * .015 + 1.2) + .20 * cos(world.x * .034 + world.y * .028 - .7);
  float groveField = .5 + .32 * cos(world.x * .026 + world.y * .019 - .5) + .18 * sin(world.x * .047 - world.y * .031 + 2.1);
  float ridgeWarped = redRidge + (fbm(q * .042 + 5.1) - .5) * .22;
  float groveWarped = groveField + (fbm(q * .048 - 2.9) - .5) * .20;
  float riverFertile = 1. - smoothstep(2.0, 17.5, riverDist);

  // 3 distinct Australian Outback ground biomes blended seamlessly:
  // 1) Riverine Eucalyptus Meadow | 2) Sun-bleached Golden Spinifex Savannah | 3) Red Centre Uluru Ochre Flats!
  float meadowPatch = fbm(q * .095 + 2.3);
  float clover = noise2d(world * 1.35);
  float blade = noise2d(world * vec2(9.2, 4.6) + vec2(0., sin(world.x * 1.6) * .35));

  vec3 grassDeep = vec3(.19, .37, .23);
  vec3 grassMid  = vec3(.34, .52, .27);
  vec3 grassWarm = vec3(.55, .62, .31);
  vec3 meadow = mix(grassDeep, grassMid, smoothstep(.22, .68, meadowPatch));
  meadow = mix(meadow, grassWarm, smoothstep(.54, .88, meadowPatch + .18 * (clover - .5)));

  // Golden Spinifex Savannah plains (warm sun-bleached straw & olive-gold for wide breathable contrast!).
  vec3 savMid   = vec3(.56, .55, .29);
  vec3 savLight = vec3(.72, .65, .36);
  vec3 savannah = mix(savMid, savLight, smoothstep(.28, .78, meadowPatch));

  // Red Centre Ochre Escarpment & Terracotta Flats (rich Uluru ironstone earth around sandstone ranges!).
  vec3 redDeep  = vec3(.58, .33, .23);
  vec3 redMid   = vec3(.72, .45, .30);
  vec3 redLight = vec3(.81, .56, .37);
  vec3 redEarth = mix(redDeep, redMid, smoothstep(.24, .68, meadowPatch));
  redEarth = mix(redEarth, redLight, smoothstep(.62, .92, meadowPatch + .14 * (clover - .5)));

  float savannahMask = smoothstep(.58, .36, groveWarped) * (1. - riverFertile * .85);
  float redMask = smoothstep(.56, .74, ridgeWarped) * (1. - riverFertile * .92);
  vec3 groundCol = mix(meadow, savannah, savannahMask * .76);
  groundCol = mix(groundCol, redEarth, redMask * .86);

  // Subtle illustrated National Park topographic elevation contour bands + soft directional grass grain.
  float elev = ridgeWarped * .65 + meadowPatch * .35;
  float contour = abs(fract(elev * 6.0) - .5);
  groundCol *= .955 + .055 * smoothstep(.04, .22, contour);
  groundCol *= .94 + fine * (.11 * (blade - .5) + .04 * (noise2d(world * 12.) - .5));

  // Localized golden-wattle wildflower clusters ONLY in lush meadow patches (zero uniform TV-static speckle!).
  float flowerPocket = smoothstep(.62, .80, fbm(world * .13 + 9.1)) * (1. - redMask) * (1. - savannahMask * .7);
  if(fine > .05 && flowerPocket > .02){
    vec2 flCell = floor(world * 2.6);
    vec2 flUv = fract(world * 2.6);
    float flRnd = hash(flCell);
    vec2 flCenter = vec2(.24 + .52 * hash(flCell + 13.7), .24 + .52 * hash(flCell + 29.3));
    float flDot = 1. - smoothstep(.07, .14, length(flUv - flCenter));
    float flowerMask = fine * flowerPocket * flDot * step(.74, flRnd);
    groundCol = mix(groundCol, mix(vec3(.96, .83, .40), vec3(.98, .93, .80), step(.88, flRnd)), flowerMask * .76);
  }

  vec3 col = groundCol;

  // Organic winding red-ochre Outback bush tracks linking real camps across the valley (exact match to 3D bridges).
  float worldTrail = 0.;
  float hoverTrail = 0.;
  for(int i = 0; i < 10; i++){
    if(i >= trailCount) break;
    vec2 a = trailEdges[i].xy;
    vec2 b = trailEdges[i].zw;
    vec2 ab = b - a;
    float len = max(length(ab), .001);
    float t = clamp(dot(world - a, ab) / (len * len), 0., 1.);
    vec2 perp = vec2(-ab.y, ab.x) / len;
    float sway = sin(t * 3.14159265) * sin(dot(a + b, vec2(.07, .11))) * 5.2;
    vec2 curvePt = a + ab * t + perp * sway;
    float dTrack = length(world - curvePt) + (fbm(world * .22 + 1.9) - .5) * .62;
    float wTrack = 1. - smoothstep(.62, 1.72, dTrack);
    worldTrail = max(worldTrail, wTrack);
    if(hoveredCamp.z > .01){
      float linked = step(min(length(a - hoveredCamp.xy), length(b - hoveredCamp.xy)), 1.5);
      hoverTrail = max(hoverTrail, wTrack * linked * hoveredCamp.z);
    }
  }
  if(worldTrail > .01){
    float trGrain = noise2d(world * 3.4);
    vec3 trackEdge = mix(vec3(.62, .43, .29), vec3(.74, .54, .37), smoothstep(.2, .8, trGrain));
    vec3 trackCore = mix(vec3(.78, .58, .40), vec3(.88, .69, .49), smoothstep(.25, .85, trGrain));
    vec3 trackCol = mix(trackEdge, trackCore, smoothstep(.35, .85, worldTrail));
    if(hoverTrail > .01){
      trackCol = mix(trackCol, vec3(1.0, .89, .58), hoverTrail * (.62 + .16 * sin(time * 3.2)));
    }
    col = mix(col, trackCol, worldTrail * .84);
  }
  // Crisp cartographic focus ring on the terrain when hovering a camp on the World Map.
  if(hoveredCamp.z > .01){
    float hd = length(world - hoveredCamp.xy);
    float pulseR = 7.7 + .22 * sin(time * 3.0);
    float hRing = (1. - smoothstep(.0, .58, abs(hd - pulseR))) * hoveredCamp.z;
    float hOuter = (1. - smoothstep(.42, 1.05, abs(hd - pulseR))) * hoveredCamp.z;
    float hGlow = (1. - smoothstep(4.2, 9.4, hd)) * hoveredCamp.z * .20;
    vec3 ringCore = mix(vec3(.27, .38, .18), vec3(1.0, .89, .58), nightAmt);
    vec3 ringEdge = mix(vec3(.96, .91, .78), vec3(.65, .78, .50), nightAmt);
    col = mix(col, ringEdge, clamp(hOuter * .52 + hGlow, 0., .72));
    col = mix(col, ringCore, clamp(hRing * .88, 0., .92));
  }

  // Warm sunlit sandstone clearing & worn footpaths inside each camp tile.
  if(!isBase){
    bool compactCamp = campStyle > .5;
    float r = length(localPos);
    float clearDist = r;
    if(!compactCamp){
      // Asymmetric rotated organic oval/kidney clearing so remote camps never look like identical round stamps!
      float ang = campSeed * 6.283185;
      float ca = cos(ang), sa = sin(ang);
      vec2 rotP = vec2(localPos.x * ca - localPos.y * sa, localPos.x * sa + localPos.y * ca);
      float asp = mix(.82, 1.18, fract(campSeed * 3.7));
      vec2 offC = vec2(fract(campSeed * 7.3) - .5, fract(campSeed * 11.1) - .5) * 1.1;
      clearDist = length((rotP - offC) * vec2(asp, 1. / asp));
    }
    float edgeNoise = (fbm(world * .26 + 4.1) - .5) * 2.15;
    float clearingR = (compactCamp ? 7.45 : campRadius + 2.25 + (fract(campSeed * 5.1) - .5) * .9) + edgeNoise;
    float inClearing = 1. - smoothstep(clearingR - 1.15, clearingR + 1.05, clearDist);

    // Soft worn footpaths connecting hearth to tents & habitats.
    float pathMask = 0.;
    for(int t = 0; t < 2; t++){
      vec2 tp = t == 0 ? tents.xy : tents.zw;
      if(length(tp) < 25.){
        vec2 ab = tp - vec2(0.);
        float proj = clamp(dot(localPos, ab) / max(dot(ab, ab), .01), 0., 1.);
        float dPath = length(localPos - ab * proj);
        pathMask = max(pathMask, 1. - smoothstep(.58, 1.45, dPath));
      }
    }
    if(compactCamp){
      float hPath = 0.;
      hPath = max(hPath, 1. - smoothstep(.42, 1.15, segDist(localPos, vec2(0.), vec2(${campHabitats.Pip.x.toFixed(2)}, ${campHabitats.Pip.z.toFixed(2)}))));
      hPath = max(hPath, 1. - smoothstep(.44, 1.18, segDist(localPos, vec2(0.), vec2(${campHabitats.Tuck.x.toFixed(2)}, ${campHabitats.Tuck.z.toFixed(2)}))));
      hPath = max(hPath, 1. - smoothstep(.38, 1.05, segDist(localPos, vec2(0.), vec2(${campHabitats.Po.x.toFixed(2)}, ${campHabitats.Po.z.toFixed(2)}))));
      hPath = max(hPath, 1. - smoothstep(.46, 1.24, segDist(localPos, vec2(0.), vec2(${(campHabitats.Mira.x - 2.65).toFixed(2)}, ${(campHabitats.Mira.z - 0.25).toFixed(2)}))));
      pathMask = max(pathMask, hPath * .62);
    }

    float earthBlend = clamp(max(inClearing, pathMask * .78), 0., 1.);
    // Biome-harmonized sandstone clearing soil (richer ochre in Red Ridge, pale warm limestone in Spinifex Flat).
    float sandGrain = noise2d(world * 3.4);
    float pebble = smoothstep(.82, .94, noise2d(world * 6.8));
    vec3 sandLight = mix(vec3(.85, .64, .45), vec3(.87, .72, .52), savannahMask * .55);
    sandLight = mix(sandLight, vec3(.83, .54, .37), redMask * .52);
    vec3 sandMid   = mix(vec3(.73, .50, .35), vec3(.75, .58, .40), savannahMask * .55);
    sandMid   = mix(sandMid, vec3(.68, .41, .28), redMask * .52);
    vec3 sandRim   = vec3(.58, .44, .31);
    vec3 earth = mix(sandMid, sandLight, smoothstep(.24, .78, 1. - clearDist / max(8.8, clearingR + 1.2) + .18 * (sandGrain - .5)));
    earth = mix(earth, sandRim, smoothstep(clearingR - 1.6, clearingR + .35, clearDist) * .52);
    earth *= .96 + fine * (.065 * (sandGrain - .5) + .08 * pebble);

    float hearthWarm = 1. - smoothstep(1.15, 2.45, r);
    earth = mix(earth, vec3(.80, .56, .39), hearthWarm * .32);

    float rimFringe = smoothstep(clearingR - 1.0, clearingR - .1, clearDist) * (1. - smoothstep(clearingR - .1, clearingR + .95, clearDist));
    col = mix(col, earth, earthBlend);
    col = mix(col, mix(vec3(.32, .50, .27), vec3(.56, .48, .28), savannahMask * .6), rimFringe * .28);

    // Flagship origin Outback Billabong Lagoon centered at (7.75, 3.65).
    if(compactCamp){
      vec2 pRel = (localPos - vec2(7.75, 3.65)) / vec2(3.45, 2.35);
      float pondDist = length(pRel) + (fbm(localPos * .68 + 3.7) - .5) * .18;
      float dInlet = segDist(localPos, vec2(14.5, -1.2), vec2(10.2, 1.9));
      float dOutflow = segDist(localPos, vec2(8.8, 5.1), vec2(12.2, 10.6));
      float creekD = min(dInlet, dOutflow) + (fbm(localPos * .85 - 2.4) - .5) * .22;
      float waterDist = min(pondDist, creekD / .96);
      float pondBank = 1. - smoothstep(.93, 1.26, waterDist);
      float pondWater = 1. - smoothstep(.80, .95, waterDist);
      if(pondBank > .01){
        vec3 drySand = vec3(.80, .63, .45);
        vec3 wetSand = vec3(.48, .38, .28);
        vec3 bankSand = mix(wetSand, drySand, smoothstep(.86, 1.18, waterDist));
        col = mix(col, bankSand, pondBank * .84);
      }
      if(pondWater > .01){
        float pd = clamp(1. - waterDist / .92, 0., 1.);
        float flowT = time * .38;
        float wave1 = fbm(localPos * 1.9 + vec2(flowT * .42, -flowT * .72));
        float wave2 = fbm(localPos * 3.2 - vec2(flowT * .32, flowT * .48));
        float caustic = smoothstep(.38, .82, wave1 * .62 + wave2 * .38);
        float ringDist = length(localPos - vec2(${campHabitats.Mira.x.toFixed(2)}, ${campHabitats.Mira.z.toFixed(2)}));
        float ring = pow(sin(ringDist * 9.5 - time * 2.5) * .5 + .5, 2.0) * smoothstep(1.65, .15, ringDist);
        vec3 shallowDay = vec3(.24, .71, .69);
        vec3 deepDay    = vec3(.09, .43, .53);
        vec3 shallowNight = vec3(.14, .39, .49);
        vec3 deepNight    = vec3(.06, .19, .30);
        vec3 shallow = mix(shallowDay, shallowNight, nightAmt * .72);
        vec3 deep = mix(deepDay, deepNight, nightAmt * .72);
        vec3 waterCol = mix(shallow, deep, smoothstep(.08, .72, pd));
        vec3 shimmerCol = mix(vec3(.28, .44, .42), vec3(.44, .30, .16), goldenAmt * .82);
        shimmerCol = mix(shimmerCol, vec3(.22, .36, .48), nightAmt * .64);
        waterCol += shimmerCol * (caustic * .50 + ring * .28 * smoothstep(.14, .80, pd));
        float fireRefl = exp(-.07 * dot(localPos - vec2(5.2, 2.8), localPos - vec2(5.2, 2.8))) * (.45 + .55 * caustic);
        waterCol += vec3(.58, .34, .14) * fireRefl * (goldenAmt * .35 + nightAmt * .52);
        float foam = smoothstep(.80, .89, waterDist) * (1. - smoothstep(.89, .95, waterDist));
        waterCol = mix(waterCol, mix(vec3(.88, .95, .94), vec3(.52, .68, .76), nightAmt * .62), clamp(foam * .44, 0., .75));
        col = mix(col, waterCol, pondWater);
        waterMask = max(waterMask, pondWater);
      }
    }
  }

  // Continuous diagonal meandering Outback River & tributary curving seamlessly across the entire infinite world!
  // Automatically yields gently around every camp clearing so no workspace is ever flooded.
  float minCampD = 999.;
  for(int i = 0; i < 12; i++){
    if(i >= campCount) break;
    minCampD = min(minCampD, length(world - campSites[i]));
  }
  float campClearPush = (1. - smoothstep(8.8, 15.6, minCampD)) * 12.5;
  float rDist = riverDist + campClearPush;
  if(rDist < 3.6){
    float bankMask = 1. - smoothstep(.2, 3.1, rDist);
    float riverMask = 1. - smoothstep(-.45, .65, rDist);
    vec3 dryBank = mix(vec3(.80, .63, .45), vec3(.44, .40, .35), nightAmt * .62);
    vec3 wetBank = mix(vec3(.50, .40, .29), vec3(.26, .26, .27), nightAmt * .62);
    col = mix(col, mix(wetBank, dryBank, smoothstep(.25, 2.6, rDist)), bankMask * .82);
    if(riverMask > .01){
      float depth = clamp(-rDist / 3.8, 0., 1.);
      float flow = time * .28;
      float w1 = fbm(world * .42 + vec2(flow * .36, -flow * .24));
      float w2 = fbm(world * .88 - vec2(flow * .22, flow * .32));
      float caustic = smoothstep(.36, .82, w1 * .6 + w2 * .4);
      vec3 shDay = vec3(.22, .64, .64);
      vec3 dpDay = vec3(.09, .38, .48);
      vec3 shNight = vec3(.12, .32, .42);
      vec3 dpNight = vec3(.06, .16, .26);
      vec3 wCol = mix(mix(shDay, shNight, nightAmt * .76), mix(dpDay, dpNight, nightAmt * .76), smoothstep(.05, .75, depth));
      vec3 glint = mix(vec3(.22, .36, .36), vec3(.42, .28, .15), goldenAmt * .8);
      glint = mix(glint, vec3(.18, .30, .42), nightAmt * .68);
      wCol += glint * caustic * .42;
      float edgeFoam = smoothstep(-.55, -.1, rDist) * (1. - smoothstep(-.1, .55, rDist));
      wCol = mix(wCol, mix(vec3(.86, .93, .92), vec3(.46, .62, .70), nightAmt * .64), edgeFoam * .36);
      // Shallow sandstone stepping-stone ford & turquoise riffle wherever a bush trail crosses the river!
      if(worldTrail > .12){
        float fordRipple = smoothstep(.18, .72, worldTrail);
        vec3 shallowFord = mix(vec3(.44, .68, .62), vec3(.22, .38, .44), nightAmt * .72);
        wCol = mix(wCol, shallowFord, fordRipple * .45);
        float stonePat = smoothstep(.62, .78, noise2d(world * 1.85));
        vec3 stepStone = mix(vec3(.78, .60, .44), vec3(.42, .39, .36), nightAmt * .64);
        wCol = mix(wCol, stepStone, fordRipple * stonePat * .82);
      }
      col = mix(col, wCol, riverMask);
      waterMask = max(waterMask, riverMask * (1. - worldTrail * .55));
    }
  }
  return col;
}

void main(){
  // Continuous lighting curve from dusk in [0..1]:
  // 0.0 = Po Gumlight (Bright Sunlit Day) | 0.5 = Golden Dusk | 1.0 = Po Bushnight (Cool Moonlit Campfire)
  float golden = sin(clamp(dusk,0.,1.) * 3.14159265);
  float night = smoothstep(.38, .94, dusk);
  float lanternGlow = smoothstep(.18, .72, dusk);

  // Rotating directional sun/moon vector for crisp diorama shadows & facets.
  float sunAngle = mix(.58, 2.28, clamp(dusk, 0., 1.));
  float sunElev = mix(.82, .34, golden * .76 + night * .38);
  vec3 sunDir = normalize(vec3(-cos(sunAngle), sunElev, sin(sunAngle) * .7 + .35));
  vec2 shadowDir = normalize(vec2(cos(sunAngle), -sin(sunAngle) * .7 - .35)) * mix(.52, 1.22, golden);

  // Fade all local camp lighting smoothly before crossing onto shared outer terrain.
  float weight = base ? 0. : 1. - smoothstep(.74, 1., max(abs(pos.x)/${tile.x / 2}., abs(pos.z)/${tile.z / 2}.));
  float r = base ? 100. : length(pos.xz);
  float stokeAmt = clamp(stoke, 0., 1.5);
  float flicker = 1. + (.055 + .07 * stokeAmt)*sin(time*(8.7 + 4.5 * stokeAmt)) + .028*sin(time*17.1 + pos.x);
  float fire = exp(-.15*r*r) * flicker * (1. + .55 * stokeAmt);
  float halo = exp(-.045*r*r) * (.96 + .04*sin(time*5.3)) * (1. + .38 * stokeAmt);

  vec2 left = pos.xz - tents.xy, right = pos.xz - tents.zw;
  float tentDist = min(dot(left,left), dot(right,right));
  float bulbs = base ? 0. : exp(-.24*tentDist);
  // Warm golden pools aligned with our spacious sanctuary lanterns, festoon arches, Po's map table, Tuck's burrow & Mira's jetty!
  float rimPostGlow = 0.;
  if(!base && campStyle > .5){
    float dP1 = dot(pos.xz - vec2(5.85, -6.95), pos.xz - vec2(5.85, -6.95));
    float dP2 = dot(pos.xz - vec2(0.93, -6.51), pos.xz - vec2(0.93, -6.51));
    float dP3 = dot(pos.xz - vec2(-9.65, 0.65), pos.xz - vec2(-9.65, 0.65));
    float dP4 = dot(pos.xz - vec2(-7.55, 5.55), pos.xz - vec2(-7.55, 5.55));
    float dP5 = dot(pos.xz - vec2(9.87, -3.40), pos.xz - vec2(9.87, -3.40));
    float dP6 = dot(pos.xz - vec2(9.55, 5.35), pos.xz - vec2(9.55, 5.35));
    float dP7 = dot(pos.xz - vec2(0.60, -6.65), pos.xz - vec2(0.60, -6.65));
    float dP8 = dot(pos.xz - vec2(5.50, -5.35), pos.xz - vec2(5.50, -5.35));
    rimPostGlow = (
      exp(-.15 * dP1) + .95 * exp(-.18 * dP2) + exp(-.15 * dP3) + .95 * exp(-.18 * dP4)
      + .92 * exp(-.16 * dP5) + .90 * exp(-.18 * dP6) + .75 * exp(-.14 * dP7) + .75 * exp(-.14 * dP8)
    ) * .54;
  }

  vec3 c = rgb;
  vec2 uv = gl_FragCoord.xy / size - .5;
  float grain = hash(gl_FragCoord.xy) - .5;

  // Per-pixel normals: smooth analytical normals on actors, crisp faceted diorama normals on world props.
  vec3 V = normalize(vec3(view.y * .82, .56, view.x * .82));
  vec3 N = actor ? normalize(vNormal) : normalize(cross(dFdx(pos), dFdy(pos)));
  if(!actor && dot(N, V) < 0.) N = -N;

  // True Pixar / Studio Ghibli Warm-vs-Cool palettes aligned with Po Gumlight (day) & Po Bushnight (night).
  vec3 sunCol = mix(vec3(1.08, 1.01, .90), vec3(1.16, .70, .42), golden);
  sunCol = mix(sunCol, vec3(.44, .58, .86), night);
  vec3 skyCol = mix(vec3(.64, .78, .90), vec3(.52, .40, .64), golden);
  skyCol = mix(skyCol, vec3(.18, .27, .46), night);
  vec3 shadowTint = mix(vec3(.46, .50, .58), vec3(.32, .27, .46), golden);
  shadowTint = mix(shadowTint, vec3(.12, .17, .28), night);

  if(!actor){
    float depth = dot(pos.xz, view.yx);
    // Smooth Nintendo-style circular 4x4 Bayer dither dissolve ONLY on tall foreground occluders (tents/high canopies)
    // when orbiting directly behind them, never hard rectangular cutouts, never slices burrows/benches/easels!
    if(!base && depth > 1.8 && pos.y > 1.15){
      float fade = 0.;
      for(int i=0; i<population; i++){
        vec2 delta = pos.xz - feet[i];
        float gap = dot(delta, view.yx);
        if(gap > 1.8){
          float side = dot(delta, vec2(view.x, -view.y));
          float vOff = (pos.y * .866 - gap * .5) - .68;
          float dEll = length(vec2(side / .95, vOff / 1.05));
          fade = max(fade, 1. - smoothstep(.42, .96, dEll));
        }
      }
      if(fade > .01){
        ivec2 px = ivec2(mod(gl_FragCoord.xy, 4.));
        int idx = px.y * 4 + px.x;
        float bayer = (
          idx == 0 ? 0. : idx == 1 ? 8. : idx == 2 ? 2. : idx == 3 ? 10. :
          idx == 4 ? 12. : idx == 5 ? 4. : idx == 6 ? 14. : idx == 7 ? 6. :
          idx == 8 ? 3. : idx == 9 ? 11. : idx == 10 ? 1. : idx == 11 ? 9. :
          idx == 12 ? 15. : idx == 13 ? 7. : idx == 14 ? 13. : 5.
        ) / 16.;
        if(fade * .88 > bayer) discard;
      }
    }
    if(pos.y < .04){
      vec2 world = pos.xz + tileOrigin;
      float waterMask = 0.;
      c = terrain(world, pos.xz, base, night, golden, waterMask) * (1. + .042*(hash(floor(world*48.)) - .5));

      // Grounded contact AO + directional sun-cast shadows for crew, tents, and trees.
      float shadow = 1.;
      for(int i=0; i<population; i++){
        vec2 d = pos.xz - feet[i];
        shadow *= 1. - .64*exp(-2.6*dot(d,d));
        vec2 castOff = d - shadowDir * .62;
        shadow *= 1. - .38*exp(-1.25*dot(castOff, castOff));
      }
      vec2 tentCastL = left - shadowDir * 1.25;
      vec2 tentCastR = right - shadowDir * 1.25;
      float tentCast = min(dot(tentCastL, tentCastL), dot(tentCastR, tentCastR));
      shadow *= 1. - .68*exp(-.34*tentDist);
      shadow *= 1. - .38*exp(-.22*tentCast);

      // Soft drifting dappled eucalyptus canopy shadows around the meadow perimeter & camp trees.
      vec2 trL = pos.xz - (trees.xy + shadowDir * 1.15);
      vec2 trR = pos.xz - (trees.zw + shadowDir * 1.15);
      float treeShadow = min(dot(trL, trL), dot(trR, trR));
      float dapple = .62 + .38 * noise2d(world * 1.15 + vec2(time * .09, -time * .06));
      shadow *= 1. - .42 * dapple * exp(-.14 * treeShadow);
      if(!base){
        float outerCanopy = smoothstep(9.5, 14.5, r) * smoothstep(.42, .78, noise2d(world * .42 + vec2(time * .05, 0.)));
        shadow *= 1. - .24 * outerCanopy;
      }

      float groundShadow = mix(1., shadow, weight);
      vec3 litGround = mix(c * shadowTint * 1.32, c * (sunCol * .86 + skyCol * .28), groundShadow);
      // Gentle cool twilight vignette toward outer bushland (dramatic warm-vs-cool Bushnight contrast).
      litGround = mix(litGround, litGround * vec3(.78, .84, .96), smoothstep(8.5, 16.5, r) * (.18 + .32 * night));
      if(waterMask > .01){
        float wNoise = fbm(world * 1.15 + vec2(time * .32, -time * .24));
        float spec = pow(smoothstep(.38, .88, wNoise), 2.8);
        litGround += sunCol * waterMask * (mix(.14, .06, night) + mix(.28, .12, night) * spec);
      }
      // Crisp interactive ground focus ring beneath hovered or selected actor (zero z-fighting, grounded on terrain!).
      if(!base && focusRing.z > .01){
        float rd = length(pos.xz - focusRing.xy);
        float pulse = .92 + .08 * sin(time * 4.0);
        float ringEdge = exp(-145. * pow(rd - .68, 2.));
        float ringHalo = exp(-18. * pow(rd - .68, 2.)) * .28;
        float innerWash = smoothstep(.68, .12, rd) * .10;
        vec3 ringCol = mix(vec3(.30, .50, .22), vec3(.68, .82, .52), night);
        litGround = mix(litGround, ringCol, clamp((ringEdge * .72 + ringHalo + innerWash) * focusRing.z * pulse, 0., .68));
      }
      c = litGround;
    }else{
      // Material-aware procedural world-space textures for tactile handcrafted diorama surfaces (zero UVs, zero seams!).
      float fineTex = 1. - smoothstep(.04, .24, 2. / (size.x * view.z));
      bool isLeaf = rgb.g > rgb.r * 1.03 && rgb.g > rgb.b * 1.08 && pos.y > .68;
      bool isCanvas = !base && tentDist < 6.8 && pos.y > .22 && (rgb.r + rgb.g + rgb.b) > 1.38 && !isLeaf;
      bool isEmberCore = !base && r < .72 && pos.y < .20 && rgb.r > rgb.g * 1.75;
      bool isRock = pos.y <= .78 && !isLeaf && !isCanvas && !isEmberCore;

      float ndl = dot(N, sunDir);
      // Softer wrap diffuse on foliage puffs melts low-poly facets into lush sunlit eucalyptus crowns!
      float wrapBias = isLeaf ? .52 : .30;
      float wrap = clamp((ndl + wrapBias) / (1. + wrapBias), 0., 1.);
      float toon = mix(wrap, smoothstep(.08, .54, wrap) * .60 + .40 * wrap, isLeaf ? .28 : .46);
      float hemi = .5 + .5 * N.y;
      float rim = pow(1. - clamp(abs(dot(N, V)), 0., 1.), isLeaf ? 2.4 : 3.0);

      float matTex = 1.;
      if(isLeaf){
        float dapple = fbm(pos.xz * 2.6 + pos.y * 1.8);
        float leafStipple = noise2d(pos.xz * 9.5 + pos.y * 7.2);
        matTex = .88 + .18 * dapple + fineTex * .07 * (leafStipple - .5);
      }else if(isCanvas){
        float weave = fbm(pos.xz * 12. + pos.y * 9.5);
        float seam = smoothstep(.08, .22, abs(fract((pos.x + pos.z) * 1.4) - .5));
        matTex = .92 + .10 * weave + fineTex * .03 * (seam - .5);
      }else if(isRock){
        float mineral = noise2d(pos.xz * 15. + pos.y * 13.);
        float grit = noise2d(pos.xz * 32. - pos.y * 24.);
        matTex = .88 + .14 * mineral + fineTex * .08 * (grit - .5);
      }else{
        // Ghost Gum bark & handcrafted timber wood grain (vertical fibrous striations).
        float barkGrain = noise2d(vec2(pos.x * 11. + pos.z * 11., pos.y * 2.5));
        float mottle = fbm(pos.xz * 3.8 + pos.y * 1.7);
        matTex = .89 + .12 * mottle + fineTex * .08 * (barkGrain - .5);
      }

      float ao = .72 + .28 * smoothstep(.04, .54, pos.y);
      vec3 direct = sunCol * toon * .94;
      vec3 ambient = mix(shadowTint, skyCol, hemi) * .64;
      c = c * (matTex + .028 * grain) * ao * (direct + ambient);
      c += sunCol * rim * ((isLeaf ? .18 : .13) + .19 * golden + .14 * night) * (.4 + .6 * hemi);
      // Warm sunlit olive-gold top highlight on eucalyptus crowns & crisp emerald-teal moonlight lift at night.
      if(isLeaf){
        c += vec3(.09, .11, .02) * max(0., N.y) * (1. - night) * .48;
        c += rgb * vec3(.06, .20, .16) * night;
      }
      // Subtle warm backlit lantern glow through canvas tent walls at Dusk & Night!
      if(isCanvas){
        float backlit = exp(-.36 * tentDist) * smoothstep(.22, 1.35, pos.y) * lanternGlow;
        c += vec3(.90, .54, .22) * backlit * .16;
      }
      // Calibrate campfire ember bed so Morning reads as authentic smoldering coals while Night radiates rich ruby-amber heat!
      if(isEmberCore){
        vec3 ashCoal = vec3(.26, .20, .18);
        vec3 hotEmber = rgb * (1.16 + .36 * flicker + .42 * stokeAmt);
        c = mix(ashCoal, hotEmber, .24 + .76 * max(lanternGlow, stokeAmt * .6));
      }
    }

    // Local warm campfire, porch lantern, festoon & perimeter lantern pools (contrasting with cool Bushnight!).
    float bark = exp(-.48*min(dot(pos.xz-trees.xy,pos.xz-trees.xy), dot(pos.xz-trees.zw,pos.xz-trees.zw)));
    float firePower = mix(.18, 1.04, lanternGlow) + .26 * stokeAmt;
    float stoneCalm = (pos.y > .04 && r < 1.95) ? .52 : 1.;
    vec3 warmLight = vec3(1.08, .58, .17) * (fire * .86 * stoneCalm + halo * .38)
                   + vec3(1.04, .70, .28) * (bulbs * .62 + rimPostGlow) * (.32 + .68 * lanternGlow)
                   + vec3(.96, .58, .22) * bark * .36 * lanternGlow;
    c += weight * (rgb + .04) * warmLight * firePower;
  }else{
    // Instanced critters with plush Pixar-clay / velvet micro-fur shading & crisp glossy eyes/noses!
    float ndl = dot(N, sunDir);
    float wrap = clamp((ndl + .46) / 1.46, 0., 1.);
    float toon = mix(wrap, smoothstep(.04, .52, wrap) * .52 + .48 * wrap, .36);
    float hemi = .5 + .5 * N.y;
    vec3 toFire = normalize(vec3(-pos.x, 1.15 - pos.y, -pos.z));
    float wrapFire = clamp((dot(N, toFire) + .35) / 1.35, 0., 1.);
    float fireBounce = wrapFire * exp(-.042*r*r) * (.34 + .86 * lanternGlow + .45 * stokeAmt);
    float rim = pow(1. - clamp(abs(dot(N, V)), 0., 1.), 2.4);

    float peakCol = max(rgb.r, max(rgb.g, rgb.b));
    bool isGlossy = peakCol < .24;
    bool isCatchlight = rgb.r > .92 && rgb.g > .90 && rgb.b > .80;
    float furTex = (isGlossy || isCatchlight || lamp > .1) ? 1. : .97 + .055 * (noise2d(pos.xy * 26. + pos.z * 26.) - .5);
    float specPow = isGlossy ? 42. : 16.;
    float specAmt = isGlossy ? .36 : .09;
    float spec = pow(max(0., dot(reflect(-sunDir, N), V)), specPow) * specAmt;
    float bellyAo = .88 + .12 * smoothstep(.05, .65, pos.y);

    vec3 direct = sunCol * toon * .84;
    vec3 ambient = mix(shadowTint * 1.48, skyCol * 1.28, hemi) * .76;
    c = rgb * furTex * bellyAo * (direct + ambient)
      + sunCol * spec
      + (rgb + .14) * vec3(1.06, .58, .18) * fireBounce * .72
      + (rgb + .10) * vec3(.90, .60, .28) * (halo * .24 + bulbs * .30) * lanternGlow
      + mix(sunCol, vec3(.58, .72, .96), night * .60) * rim * (isGlossy ? .14 : .24 + .16 * golden);
    c += grain * .014;
    // Softly blend non-selected feet pads into the ground.
    if(pos.y < .05 && !(rgb.g > rgb.r && rgb.g > rgb.b)) c *= .76;
  }

  // Subtle horizon depth haze matching Po Gumlight / Po Bushnight.
  float horizon = smoothstep(-.06, .62, uv.y);
  vec3 hazeCol = mix(vec3(.88, .82, .72), vec3(.78, .50, .42), golden);
  hazeCol = mix(hazeCol, vec3(.12, .16, .24), night);
  c = mix(c, hazeCol, horizon * (.06 + .08 * golden + .12 * night) * (1. - lamp));

  // Restrained warm emissive lift (gentle in sunlit Morning, luminous glow at Dusk & Bushnight, boosted when stoked!).
  vec3 emissive = rgb * (mix(1.06, 1.32, lanternGlow) + .06 * flicker + .18 * stokeAmt);
  c = mix(c, emissive, lamp);
  c *= 1. - .34 * dot(uv, uv);
  color = vec4(c, 1.);
}
`;
