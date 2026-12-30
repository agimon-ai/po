import { campRandom, detailRandom, type CampObject } from '../_domain/campObjects';
import { isSignatureCamp, planCamp, stringLight, tile } from '../_domain/campPlacement';

export function campMesh(layout = planCamp('default'), ground = true, wild = false) {
  const soil = campRandom('soil:' + layout.key);
  const V: number[] = [],
    pi = Math.PI,
    sin = Math.sin,
    cos = Math.cos;

  function tri(a: number[], b: number[], d: number[], h: number, l: number) {
    const color = [16, 8, 0].map((i) => Math.min(1, (((h >> i) & 255) * l) / 255));
    for (const p of [a, b, d]) V.push(...p, ...color);
  }

  // Rings describe low polygon meshes, tapering from base to crown.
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
          const t = (j * 2 * pi) / n + angle;
          return [x + r * w * cos(t), Y, z + r * d * sin(t)];
        });
      if (prev)
        for (let j = 0; j < n; j++) {
          const i = (j + 1) % n,
            t = ((j + 0.5) * 2 * pi) / n + angle,
            L = 0.92 + 0.08 * sin(t) - 0.06 * cos(t) + 0.08 * (rings[k - 1] - r);
          tri(prev[j], prev[i], pts[i], color, L);
          tri(prev[j], pts[i], pts[j], color, L);
          if (k === rings.length - 1) tri(pts[j], pts[i], [x, Y, z], color, 1.04);
        }
      prev = pts;
    });
  }

  // True rigid-body rotated 3D cuboid (zero shearing when angle !== 0).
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

  // Slender angled beam / guy-rope / pole between two 3D points.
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

  // Sculpted river/sandstone rock resting cleanly on the ground.
  function stone(x: number, z: number, s: number, col: number, hScale = 0.68, rot = soil() * pi * 2) {
    mesh(x, 0.042, z, s, s * hScale, s * 0.84, col, [0.96, 1.03, 0.78, 0.36], 7, rot);
  }

  // Low beveled flagstone slab for hearth patio and footpaths (sits cleanly above y=0.04 terrain test).
  function flagstone(x: number, z: number, rx: number, rz: number, col: number, rot = 0, h = 0.045) {
    mesh(x, 0.044, z, rx, h, rz, col, [1.0, 0.86], 7, rot);
  }

  // Grounded botanical bush / fern rosette with layered sage/eucalyptus foliage and golden wattle tips.
  function shrub(plant: CampObject) {
    const { x, z, w, d, props } = plant;
    const rnd = detailRandom(plant);
    const palette = [
      [0x335a38, 0x568244, 0x9ab85b],
      [0x2a5649, 0x488068, 0x89b374],
      [0x44592c, 0x73923e, 0xb5c258],
    ][Math.floor(props.tone * 3)];
    // Soft mossy earth mound anchoring the foliage to the ground.
    mesh(x, 0.042, z, w * 0.62, 0.07, d * 0.62, 0x3b4d2e, [1, 0.55], 8, props.turn * pi);
    const height = (0.42 + props.height * 0.58) * w;
    const phase = props.turn * pi * 2;
    const tips = rnd() < 0.48;
    const count = Math.round((24 + props.form * 16) * w);
    for (let j = 0; j < count; j++) {
      const a = phase + j * 2.399;
      const r = Math.sqrt((j + 0.5) / count) * (0.72 + rnd() * 0.18);
      const dx = w * cos(a) * r,
        dz = d * sin(a) * r;
      const h = 0.06 + height * (1.12 - r * 0.62) * (0.82 + rnd() * 0.42);
      const root = [x + dx * 0.16, 0.052, z + dz * 0.16];
      const tip = [x + dx, h, z + dz];
      const ridge = [x + dx * 0.6, h * 0.78, z + dz * 0.6];
      const color = palette[j % 3];
      for (const side of [-1, 1]) {
        const edge = [ridge[0] + side * sin(a) * w * 0.155, h * 0.54, ridge[2] - side * cos(a) * d * 0.155];
        tri(root, ridge, edge, palette[0], 0.84 + side * 0.09);
        tri(edge, ridge, tip, color, 1.02 + side * 0.09);
      }
      if (tips && j < 6) {
        mesh(
          tip[0],
          h,
          tip[2],
          w * 0.068,
          w * 0.135,
          w * 0.068,
          props.tone < 0.7 ? 0xf6c952 : 0xe58654,
          [0.7, 1, 0.3],
          6,
        );
      }
    }
  }
  const compactCamp = !wild && isSignatureCamp(layout.key, layout.radius);
  function clearOfHabitats(x: number, z: number, extra = 0) {
    if (!compactCamp) return true;
    return (
      Math.hypot(x - 7.75, z - 3.65) > 4.2 + extra &&
      Math.hypot(x + 8.15, z - 4.15) > 3.2 + extra &&
      Math.hypot(x - 8.55, z + 3.95) > 2.8 + extra &&
      Math.hypot(x + 8.2, z + 1.95) > 2.4 + extra &&
      Math.hypot(x - 0.45, z + 6.35) > 2.2 + extra &&
      Math.hypot(x - 6.45, z + 2.95) > 1.8 + extra &&
      Math.hypot(x + 5.55, z - 4.85) > 1.8 + extra
    );
  }
  layout.bushes.forEach((o) => {
    if (clearOfHabitats(o.x, o.z, 0.2)) shrub(o);
  });
  layout.scrub.forEach((o) => {
    if (clearOfHabitats(o.x, o.z, 0.1)) shrub(o);
  });

  // Sculpted stratified Outback sandstone outcrops with moss caps and companion pebbles.
  for (const { x, z, w, props } of layout.rocks) {
    if (!clearOfHabitats(x, z, 0.25)) continue;
    const size = w * (0.64 + props.detail * 0.38);
    const h1 = size * (0.38 + props.height * 0.42);
    const rot = props.turn * pi;
    const sides = 7 + Math.floor(props.form * 2);
    const baseCol = props.tone < 0.5 ? 0x9b664c : 0x7e5a4d;
    const capCol = props.tone < 0.5 ? 0xc48a62 : 0xa57a60;
    // Stratified main boulder + upper ledge.
    mesh(x, 0.042, z, size, h1, size * 0.84, baseCol, [1.04, 0.96, 0.76], sides, rot);
    mesh(
      x + cos(rot) * size * 0.1,
      0.042 + h1 * 0.82,
      z + sin(rot) * size * 0.09,
      size * 0.68,
      h1 * 0.56,
      size * 0.6,
      capCol,
      [0.98, 0.86, 0.58],
      sides,
      rot + 0.35,
    );
    // Subtle sage lichen / moss patch crowning the warm rock.
    if (props.tone > 0.32) {
      mesh(
        x - cos(rot) * size * 0.14,
        0.042 + h1 * 1.28,
        z - sin(rot) * size * 0.12,
        size * 0.36,
        0.08,
        size * 0.3,
        0x5f7b44,
        [1, 0.55],
        6,
        rot,
      );
    }
    // Companion shoulder boulder + tiny pebbles grounding the outcrop.
    mesh(
      x - cos(rot) * size * 0.54,
      0.042,
      z - sin(rot) * size * 0.44,
      size * 0.44,
      h1 * 0.48,
      size * 0.4,
      0x745044,
      [0.96, 1.0, 0.52],
      6,
      rot + 1.1,
    );
    mesh(
      x + cos(rot + 1.2) * size * 0.62,
      0.042,
      z + sin(rot + 1.2) * size * 0.54,
      size * 0.22,
      h1 * 0.24,
      size * 0.2,
      0xb57f5d,
      [1, 0.75, 0.35],
      6,
      rot + 2.1,
    );
  }
  if (wild) return new Float32Array(V);

  // Handcrafted bush-camp supplies: coopered oak barrel + bucket + glowing lantern, timber supply crate, enamel cooler + bedroll.
  function supplies({ x, z, props }: CampObject) {
    const tint = [0x8c5436, 0x9c5b40, 0x73523a, 0xa87848][Math.floor(props.tone * 4)];
    // Grounded timber pallet / stone pad so gear never looks pasted on dirt.
    flagstone(x, z, 0.62, 0.48, 0x624d3d, props.turn * 0.5, 0.032);
    if (props.form < 0.36) {
      // Coopered warm oak water barrel with dark iron hoops, pale oak lid, warm lantern, and companion tin bucket.
      const h = 0.76 + props.height * 0.34;
      mesh(x - 0.06, 0.065, z, 0.4, h, 0.4, tint, [0.86, 1.02, 0.88], 12);
      for (const y of [0.22, 0.74]) mesh(x - 0.06, 0.065 + h * y, z, 0.415, 0.05, 0.415, 0x3a3432, [1, 1], 12);
      mesh(x - 0.06, 0.065 + h, z, 0.34, 0.04, 0.34, 0xcba171, [1, 0.92], 12);
      // Warm brass camp lantern resting on the barrel lid.
      mesh(x - 0.06, 0.105 + h, z, 0.088, 0.035, 0.088, 0x3b3532, [1, 0.9], 8);
      mesh(x - 0.06, 0.14 + h, z, 0.068, 0.145, 0.068, 0xffd56c, [0.88, 1, 0.88], 8);
      mesh(x - 0.06, 0.285 + h, z, 0.105, 0.045, 0.105, 0x3b3532, [1, 0.3], 8);
      // Small enamel water bucket sitting beside the barrel.
      mesh(x + 0.44, 0.065, z + 0.14, 0.17, 0.28, 0.17, 0x7b8b96, [0.82, 1.0], 10);
      mesh(x + 0.44, 0.31, z + 0.14, 0.145, 0.025, 0.145, 0x5b969c, [1, 0.95], 10);
    } else if (props.form < 0.7) {
      // Timber supply crate with corner battens, rolled map, and glowing brass oil lantern.
      box(x, 0.065, z, 0.96, 0.5, 0.68, tint);
      for (const side of [-1, 1]) box(x + side * 0.37, 0.065, z, 0.085, 0.54, 0.74, 0xcf9b63);
      box(x, 0.565, z, 1.02, 0.065, 0.74, 0xbe824c);
      // Brass lantern on top.
      mesh(x + 0.16, 0.63, z - 0.04, 0.14, 0.05, 0.14, 0x3b3532, [1, 0.9], 8);
      mesh(x + 0.16, 0.68, z - 0.04, 0.095, 0.21, 0.095, 0xffd56c, [0.9, 1, 0.9], 8);
      mesh(x + 0.16, 0.89, z - 0.04, 0.16, 0.08, 0.16, 0x3c4145, [1, 0.34], 8);
      // Rolled parchment blueprint sitting beside the lantern.
      mesh(x - 0.2, 0.655, z + 0.08, 0.24, 0.075, 0.075, 0xe8dac0, [1, 1], 8, 0.3);
    } else {
      // Enamel camp cooler with cream lid, brass clasp, and rolled wool bedroll.
      box(x, 0.065, z, 0.9, 0.48, 0.62, tint);
      box(x, 0.545, z, 0.96, 0.1, 0.68, 0xebd8b4);
      box(x, 0.41, z + 0.32, 0.14, 0.15, 0.055, 0xd9a752);
      mesh(x + 0.52, 0.16, z - 0.02, 0.19, 0.13, 0.42, 0x9b5a42, [0.92, 1, 0.92], 10, 0.22);
      mesh(x + 0.52, 0.16, z - 0.02, 0.2, 0.138, 0.06, 0x5c392b, [1, 1], 10, 0.22);
    }
  }
  layout.gear.forEach(supplies);

  if (ground) box(0, -0.3, 0, 1200, 0.3, 1200, 0x627a44);
  else box(0, 0, 0, tile.x, 0.004, tile.z, 0x627a44);

  // Wildflower & grass clusters (skip habitat footprints so blossoms never clip into Tuck's burrow or Mira's lagoon).
  for (const plant of layout.flowers) {
    const { x, z, props } = plant;
    if (!clearOfHabitats(x, z, 0.15)) {
      continue;
    }
    const rnd = detailRandom(plant);
    for (let j = 0; j < 7; j++) {
      const u = x + (rnd() - 0.5) * 0.56,
        v = z + (rnd() - 0.5) * 0.46,
        h = 0.18 + rnd() * 0.3;
      mesh(u, 0.046, v, 0.082, h, 0.08, j % 2 ? 0x6e8c42 : 0x4f7036, [1, 0.72, 0], 5);
      if (j < 3 && props.form > 0.25)
        mesh(u, 0.046 + h, v, 0.075, 0.082, 0.075, props.tone < 0.5 ? 0xf6cf55 : 0xe87b54, [0.55, 1, 0.6], 6);
    }
  }

  // Festoon string light wire between paired tents.
  if (layout.tents.length === 2) {
    for (let j = 0; j <= 120; j++) {
      const { x, y, z } = stringLight(layout.tents, j / 120);
      box(x, y, z, 0.12, 0.024, 0.032, 0x3b2c25);
    }
  }

  // Architectural Outback canvas expedition shelters on planked timber decks with guy-ropes, warm interior glow & side props.
  function shelter({ x, z, props }: CampObject) {
    const fabric = [0xd4b282, 0xc4754d, 0x5d8272, 0xc99c62, 0xa86b5c, 0x7e8e58][Math.floor(props.tone * 6)];
    const roofStripe = props.detail > 0.5 ? 0xf2e4cc : 0xe4d3b6;
    const h = 1.76 + props.height * 0.46;
    const sign = props.turn > 0.5 ? 1 : -1;

    // Stepped planked timber deck platform with corner posts and front entry step.
    box(x, 0.044, z, 3.64, 0.12, 2.94, 0x66432e);
    box(x, 0.155, z, 3.44, 0.045, 2.74, 0x9c6e4b);
    // Subtle deck plank grooves.
    for (let p = -1.05; p <= 1.05; p += 0.42) {
      box(x, 0.195, z + p, 3.36, 0.015, 0.035, 0x6b4731);
    }
    // Front wooden deck step + small welcome doormat.
    box(x, 0.044, z + 1.56, 1.38, 0.095, 0.36, 0x855a3c);
    box(x, 0.2, z + 1.18, 0.94, 0.025, 0.42, 0x5c7348);

    // 4 short wooden deck corner bollards.
    for (const sx of [-1.64, 1.64]) {
      for (const sz of [-1.28, 1.28]) {
        box(x + sx, 0.044, z + sz, 0.12, 0.34, 0.12, 0x593a28);
      }
    }

    if (props.form < 0.34) {
      // Sculpted canvas bell tent with contrasting apron valance, warm crown cap, and timber king pole.
      mesh(x, 0.2, z, 1.78, h, 1.38, fabric, [1, 0.96, 0.56, 0.08], 14);
      mesh(x, 0.2 + h * 0.26, z, 1.79, 0.14, 1.4, roofStripe, [1, 0.95], 14);
      mesh(x, 0.2 + h * 0.84, z, 0.44, 0.22, 0.38, roofStripe, [1, 0.2], 12);
      mesh(x, 0.2 + h, z, 0.11, 0.24, 0.11, 0x7c5136, [1, 0.3], 8);
    } else if (props.form < 0.68) {
      // Classic pitched canvas A-frame expedition tent with clean split eaves trim (zero coplanar z-fighting!).
      for (const side of [-1, 1]) {
        const edge = x + side * 1.76;
        const midX = x + side * 1.44;
        const midY = 0.22 + h * 0.18;
        const a = [edge, 0.22, z - 1.28],
          b = [edge, 0.22, z + 1.28];
        const m1 = [midX, midY, z - 1.29],
          m2 = [midX, midY, z + 1.29];
        const c = [x, 0.2 + h, z - 1.34],
          d = [x, 0.2 + h, z + 1.34];
        tri(a, b, m1, roofStripe, 0.98 + side * 0.06);
        tri(m1, b, m2, roofStripe, 0.98 + side * 0.06);
        tri(m1, m2, c, fabric, 0.96 + side * 0.08);
        tri(c, m2, d, fabric, 0.96 + side * 0.08);
        tri(a, c, [x, 0.22, z - 1.28], fabric, 0.84);
        tri(b, d, [x, 0.22, z + 1.28], fabric, 0.95);
      }
      // Exposed timber ridge pole & front/back upright king poles.
      box(x, 0.18 + h, z, 0.14, 0.14, 2.86, 0x724930);
      box(x, 0.2, z + 1.32, 0.09, h + 0.06, 0.09, 0x623e29);
      box(x, 0.2, z - 1.32, 0.09, h + 0.06, 0.09, 0x623e29);
    } else {
      // Safari cupola canvas tent with vented fly-cap and timber rafters.
      mesh(x, 0.2, z, 1.76, h, 1.38, fabric, [1, 0.95, 0.72, 0.38], 12);
      mesh(x, 0.2 + h * 0.22, z, 1.78, 0.12, 1.4, roofStripe, [1, 0.95], 12);
      mesh(x, 0.2 + h - 0.02, z, 0.88, 0.22, 0.68, roofStripe, [1, 0.62], 10);
    }

    // Diagonal guy-ropes staked neatly to wooden pegs at the tent flanks (tight within tent footprint).
    for (const sx of [-1, 1]) {
      for (const sz of [-0.72, 0.72]) {
        const pegX = x + sx * 2.02;
        const pegZ = z + sz * 1.15;
        strut([x + sx * 1.42, 0.2 + h * 0.36, z + sz], [pegX, 0.16, pegZ], 0.015, 0xd8c4a0);
        box(pegX, 0.045, pegZ, 0.07, 0.18, 0.07, 0x5c3c28);
      }
    }

    // Rolled-open canvas tent entrance revealing a warm lantern-lit interior (no ugly flat black cone!).
    // Deep recessed interior frame.
    mesh(x, 0.2, z + 1.24, 0.56, h * 0.54, 0.18, 0x452d25, [1, 0.86, 0.18], 10);
    // Warm cozy interior light spill + woven bedroll visible inside doorway.
    mesh(x, 0.22, z + 1.31, 0.36, h * 0.34, 0.06, 0xd89242, [1, 0.84, 0.2], 10);
    mesh(x, 0.23, z + 1.28, 0.24, 0.11, 0.16, 0x8d5240, [0.95, 1, 0.9], 8);
    // Rolled-back canvas door flaps flanking both sides of the entrance.
    for (const sx of [-1, 1]) {
      mesh(x + sx * 0.52, 0.22, z + 1.32, 0.11, h * 0.44, 0.11, roofStripe, [0.95, 1.0, 0.72], 8);
    }

    // Clean architectural entrance lantern suspended neatly beneath the tent peak + neat rolled ochre swag on the deck.
    const lanY = 0.2 + h * 0.56;
    strut([x, lanY + 0.16, z + 1.38], [x, lanY, z + 1.38], 0.013, 0x3b2c27);
    mesh(x, lanY - 0.14, z + 1.38, 0.08, 0.15, 0.08, 0xffd56c, [0.88, 1, 0.88], 8);
    mesh(x, lanY + 0.01, z + 1.38, 0.125, 0.05, 0.125, 0x3e3531, [1, 0.3], 8);
    mesh(x - 1.16, 0.25, z + 1.24, 0.15, 0.11, 0.34, 0xc4754d, [0.92, 1, 0.92], 9, 0.22);
    mesh(x - 1.16, 0.25, z + 1.24, 0.16, 0.12, 0.05, 0x5c392b, [1, 1], 9, 0.22);

    // Subtle timber string-light mast (when paired) and expedition pennant pole.
    if (layout.tents.length === 2) box(x, 0.044, z, 0.085, 3.06, 0.085, 0x674531);
    if (props.detail > 0.35) {
      box(x + 1.48 * sign, 0.16, z + 1.1, 0.065, h + 0.32, 0.065, 0x644230);
      // Tapered triangular expedition pennant flag.
      const px = x + 1.48 * sign,
        py = 0.16 + h + 0.28,
        pz = z + 1.1;
      tri([px, py, pz], [px, py - 0.24, pz], [px - 0.52 * sign, py - 0.12, pz], 0xc96842, 1.04);
    }
  }
  layout.tents.forEach(shelter);

  // Hand-hewn Outback split-log campfire benches nestled solidly into the earth on broad mossy river-stone chocks.
  function trunk({ x, z, props }: CampObject) {
    const angle = (props.turn - 0.5) * 0.72;
    const length = 0.86 + props.form * 0.3;
    const radius = 0.2 + props.height * 0.065;
    const wood = props.tone < 0.5 ? 0x76472e : 0x8a5438;
    const heartwood = 0xdba974;
    const yaw = Math.atan2(angle, length);
    const baseY = 0.044 + radius * 0.76;
    // Broad grounded mossy river-stone chocks cradling the log firmly onto the grass (zero floating gap!).
    for (const side of [-0.58, 0.58]) {
      mesh(x + side * length, 0.042, z + side * angle, 0.22, 0.14, radius * 1.15, 0x6e5b52, [1.0, 0.82], 7, yaw);
    }
    const end = (side: number, k: number) => {
      const a = (k * pi) / 4;
      // Flatten the very top facet slightly so it reads as a hewn split-log bench seat.
      const ry = Math.min(0.74, cos(a)) * radius;
      return [x + side * length, baseY + ry, z + side * angle + radius * sin(a)];
    };
    for (let k = 0; k < 8; k++) {
      const a = end(-1, k),
        b = end(1, k),
        c = end(-1, k + 1),
        e = end(1, k + 1);
      const topFacet = k === 0 || k === 7;
      const col = topFacet ? heartwood : wood;
      tri(a, b, c, col, topFacet ? 1.02 : k % 2 ? 0.9 : 1.02);
      tri(c, b, e, col, topFacet ? 1.02 : k % 2 ? 0.9 : 1.02);
      for (const side of [-1, 1])
        tri(end(side, k), end(side, k + 1), [x + side * length, baseY, z + side * angle], 0xe6bb8a, 1);
    }
    // Slim folded sage/ochre woven camp throw tucked flush onto the hewn top seat.
    if (props.tone < 0.65) {
      box(
        x - length * 0.24,
        baseY + radius * 0.75,
        z - angle * 0.24,
        0.42,
        0.032,
        radius * 1.28,
        props.tone < 0.35 ? 0x567549 : 0xbe6f48,
        yaw,
      );
    }
    // Warm glazed terracotta camp mug resting near the far end.
    if (props.detail > 0.38) {
      mesh(
        x + length * 0.44,
        baseY + radius * 0.76,
        z + angle * 0.44,
        0.068,
        0.11,
        0.068,
        props.tone < 0.5 ? 0xc96842 : 0xe4c798,
        [0.92, 1, 1],
        8,
      );
    }
  }
  if (!compactCamp) {
    layout.logs.forEach(trunk);
  }

  // Clean sculpted Outback campfire centerpiece: ash bed, glowing ember core, crossed hardwood logs, river-stone ring, sleek iron tripod + billycan & layered organic flames!
  // Charred ash bed & deep glowing ruby-amber ember bed.
  mesh(0, 0.046, 0, 1.04, 0.042, 1.04, 0x2f2321, [1, 0.92], 16);
  mesh(0, 0.074, 0, 0.68, 0.055, 0.68, 0xb83514, [1, 0.72], 14);
  mesh(0, 0.11, 0, 0.44, 0.04, 0.44, 0xe85a1c, [1, 0.58], 12);
  // 5 crossed charred firewood logs resting across the ember bed (real 3D cylindrical struts).
  for (let i = 0; i < 5; i++) {
    const a = (i * 2 * pi) / 5 + 0.28;
    const bx = cos(a) * 0.68,
      bz = sin(a) * 0.68;
    const tx = -cos(a) * 0.14 + sin(a) * 0.08,
      tz = -sin(a) * 0.14 - cos(a) * 0.08;
    strut([bx, 0.12, bz], [tx, 0.34 + (i % 2) * 0.06, tz], 0.072, i % 2 ? 0x42281e : 0x563426);
  }
  // 12 sculpted dark basalt & warm river-stone fire-ring boulders (rich contrast against the warm flame core!).
  const stonePalette = [0x5e4d47, 0x6f5951, 0x4f4340, 0x7d6559];
  for (let i = 0; i < 12; i++) {
    const a = (i * 2 * pi) / 12 + (i % 2 ? 0.06 : -0.04);
    const rad = 0.92 + (i % 3) * 0.035;
    stone(
      rad * cos(a),
      rad * sin(a),
      0.26 + (i % 3) * 0.038,
      stonePalette[i % stonePalette.length],
      0.66 + (i % 2) * 0.16,
      a * 1.7,
    );
  }
  // Forged dark-iron Outback camp tripod arching cleanly ABOVE the flames with a suspended cast-iron billycan kettle!
  for (let i = 0; i < 3; i++) {
    const a = (i * 2 * pi) / 3 - 0.42;
    strut([cos(a) * 0.92, 0.14, sin(a) * 0.92], [0, 2.02, 0], 0.026, 0x383436);
  }
  mesh(0, 1.98, 0, 0.075, 0.075, 0.075, 0x4b4442, [0.85, 1, 0.85], 7);
  strut([0, 1.96, 0], [0, 1.48, 0], 0.014, 0x453f3d);
  // Suspended cast-iron & brass-rimmed billycan kettle hanging cleanly above the highest flame tip (zero flame clipping!).
  mesh(0, 1.24, 0, 0.17, 0.21, 0.17, 0x3d383a, [0.88, 1.02, 0.92], 12);
  mesh(0, 1.41, 0, 0.176, 0.032, 0.176, 0xd4a052, [1, 1], 12);
  mesh(0, 1.45, 0, 0.15, 0.042, 0.15, 0x4f484a, [1, 0.55], 12);
  mesh(0, 1.49, 0, 0.038, 0.04, 0.038, 0xd8a858, [0.8, 1], 7);
  // Warm glazed terracotta camp mug resting on a flat hearth boulder beside the fire.
  mesh(0.98, 0.2, -0.52, 0.078, 0.125, 0.078, 0xc96842, [0.92, 1, 0.96], 8);
  mesh(0.98, 0.31, -0.52, 0.068, 0.018, 0.068, 0x4d3224, [1, 1], 8);

  // Layered sculpted campfire flame tongues: deep coral-orange outer tongues, warm amber mid-flame, golden-cream heart.
  mesh(0, 0.14, 0, 0.44, 0.96, 0.42, 0xe84d1a, [0.68, 1.0, 0.62, 0.24, 0], 10, 0.2);
  mesh(-0.14, 0.14, 0.1, 0.26, 0.72, 0.25, 0xf26f21, [0.64, 1.0, 0.48, 0], 8, 0.7);
  mesh(0.15, 0.14, -0.08, 0.24, 0.66, 0.23, 0xf47a24, [0.62, 1.0, 0.46, 0], 8, 1.4);
  mesh(0.03, 0.15, 0.05, 0.29, 0.78, 0.28, 0xffb32c, [0.66, 1.0, 0.52, 0], 9, 0.5);
  mesh(0, 0.16, 0.03, 0.16, 0.48, 0.16, 0xffe484, [0.7, 0.95, 0.35, 0], 8, 0.1);
  return new Float32Array(V);
}

export function bushland(key: string) {
  return campMesh(planCamp(key, true), false, true);
}
