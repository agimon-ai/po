import { stringLight, type CampModel } from '../_domain/campPlacement';
import type { HabitatKind } from './JourneySceneArt';
export const species = ['Po', 'Mira', 'Tuck', 'Pip', 'Moth'];
export interface Actor {
  x: number;
  y?: number;
  z: number;
  name: string | null;
  id?: string;
  running?: boolean;
  speaking?: boolean;
  attention?: boolean;
  sleeping?: boolean;
  hovered?: boolean;
  reactAge?: number;
  cursor?: { x: number; z: number };
  habitat?: HabitatKind;
  faceX?: number;
  faceZ?: number;
  lookAt?: { x: number; z: number; role: 'send' | 'receive' };
}

export interface CrewPose {
  seconds: number;
  x: number;
  y: number;
  z: number;
  moving: number;
  yaw: number;
  work: number;
  speech: number;
  attention: number;
  sleep: number;
  interact: number;
  interactRole: number;
  hover: number;
  lookYaw: number;
}

// Blend from the displayed pose, even when retargeting mid-turn, switching states, or travelling to a habitat.
export function crewPose(
  actor: Actor,
  camera: number,
  selected: boolean,
  speaking: boolean,
  seconds: number,
  previous?: CrewPose,
): CrewPose {
  const interact = actor.lookAt ? 1 : 0;
  const interactRole = actor.lookAt ? (actor.lookAt.role === 'send' ? 1 : -1) : 0;
  const targetX = actor.x;
  const targetY = actor.y ?? 0;
  const targetZ = actor.z;
  const fireYaw =
    actor.faceX !== undefined && actor.faceZ !== undefined
      ? Math.atan2(actor.faceX - targetX, actor.faceZ - targetZ)
      : Math.atan2(-targetX, -targetZ);
  const attentionTurn = (() => {
    const d = camera - fireYaw;
    return fireYaw + Math.atan2(Math.sin(d), Math.cos(d)) * 0.62;
  })();
  const speech = actor.speaking || (selected && speaking) ? 1 : 0;
  const attention = actor.attention && !speech && !interact ? 1 : 0;
  const baseYaw = actor.lookAt
    ? Math.atan2(actor.lookAt.x - targetX, actor.lookAt.z - targetZ)
    : selected
      ? camera
      : attention
        ? attentionTurn
        : fireYaw;
  const sleep = actor.sleeping && !actor.running && !speech && !attention && !interact ? 1 : 0;
  const work = actor.running && !speech && !interact ? 1 : 0;
  const hover = actor.hovered ? 1 : 0;
  // Real-time pointer Look-At IK: awake critters subtly turn their heads toward the world cursor within range!
  let lookYawTarget = 0;
  if (actor.cursor && sleep < 0.5 && !actor.lookAt) {
    const cx = actor.cursor.x - (previous?.x ?? targetX);
    const cz = actor.cursor.z - (previous?.z ?? targetZ);
    const dist = Math.hypot(cx, cz);
    if (dist > 0.25 && dist < 7.8) {
      const desired = Math.atan2(cx, cz);
      const refYaw = previous?.yaw ?? baseYaw;
      const diff = Math.atan2(Math.sin(desired - refYaw), Math.cos(desired - refYaw));
      const maxNeck = actor.name === 'Moth' ? 1.15 : 0.66;
      const weight = Math.max(0, Math.min(1, (7.8 - dist) / 5.4)) * (hover > 0.5 ? 1 : 0.72);
      lookYawTarget = Math.max(-maxNeck, Math.min(maxNeck, diff)) * weight;
    }
  }
  if (!previous || seconds < previous.seconds)
    return {
      seconds,
      x: targetX,
      y: targetY,
      z: targetZ,
      moving: 0,
      yaw: baseYaw,
      work,
      speech,
      attention,
      sleep,
      interact,
      interactRole,
      hover,
      lookYaw: lookYawTarget,
    };
  const dt = seconds - previous.seconds;
  const blend = 1 - Math.exp(-10 * dt);
  const moveBlend = 1 - Math.exp(-3.6 * dt);
  const x = previous.x + (targetX - previous.x) * moveBlend;
  const y = previous.y + (targetY - previous.y) * moveBlend;
  const z = previous.z + (targetZ - previous.z) * moveBlend;
  const distLeft = Math.hypot(targetX - x, targetZ - z);
  const moving = Math.min(1, distLeft / 0.75);
  const yawTarget = moving > 0.16 ? Math.atan2(targetX - x, targetZ - z) : baseYaw;
  const delta = yawTarget - previous.yaw;
  return {
    seconds,
    x,
    y,
    z,
    moving,
    yaw: previous.yaw + Math.atan2(Math.sin(delta), Math.cos(delta)) * blend,
    work: previous.work + (work - previous.work) * blend,
    speech: previous.speech + (speech - previous.speech) * blend,
    attention: previous.attention + (attention - previous.attention) * blend,
    sleep: previous.sleep + (sleep - previous.sleep) * blend,
    interact: previous.interact + (interact - previous.interact) * blend,
    interactRole: interact ? interactRole : previous.interactRole,
    hover: previous.hover + (hover - previous.hover) * blend,
    lookYaw: previous.lookYaw + (lookYawTarget - previous.lookYaw) * blend,
  };
}

// One instanced sphere per part: center, radii, tint, yaw and roll.
export function crewMesh(
  crew: Actor[],
  angle: number,
  focus: number | null,
  t: number,
  customScenery = false,
  speaking = false,
  tents?: CampModel['tents'],
  pose?: CrewPose,
) {
  const { cos, sin } = Math;
  const instances: number[] = [];
  let origin = [0, 0, 0],
    yaw = 0;
  function ball(x: number, y: number, z: number, w: number, h: number, d: number, color: number, roll = 0) {
    const C = cos(yaw),
      S = sin(yaw);
    instances.push(
      origin[0] + x * C + z * S,
      origin[1] + y,
      origin[2] + z * C - x * S,
      w,
      h,
      d,
      ((color >> 16) & 255) / 255,
      ((color >> 8) & 255) / 255,
      (color & 255) / 255,
      yaw,
      roll,
    );
  }
  function model(i: number, t: number, slot: number) {
    const a = crew[slot],
      sel = focus === slot,
      {
        x: poseX,
        y: poseY,
        z: poseZ,
        moving,
        yaw: rootRaw,
        work,
        speech,
        attention,
        sleep,
        interact,
        interactRole,
        hover,
        lookYaw,
      } = pose ?? crewPose(a, angle, sel, speaking, t),
      inPond = a.habitat === 'pond' && work > 0.15 && moving < 0.35,
      inPerch = a.habitat === 'perch' && poseY > 0.45,
      inBurrow = a.habitat === 'burrow' && work > 0.15,
      inEasel = a.habitat === 'easel' && work > 0.15,
      inDesk = a.habitat === 'desk' && work > 0.15,
      reactAge = a.reactAge,
      reactActive = reactAge !== undefined && reactAge >= 0 && reactAge < 1.35,
      reactHop = reactActive ? Math.max(0, sin(reactAge * Math.PI * 2.1)) * Math.exp(-reactAge * 2.2) * 0.34 : 0,
      reactSquash = reactActive ? sin(reactAge * Math.PI * 4.2) * Math.exp(-reactAge * 2.8) * 0.12 : 0,
      reactWave = reactActive ? Math.exp(-reactAge * 2.0) : 0,
      swimPhase = t * 0.85,
      swimX = inPond ? cos(swimPhase) * 0.36 : 0,
      swimZ = inPond ? sin(swimPhase) * 0.2 : 0,
      swimY = inPond ? 0.028 * sin(t * 3.2) : 0,
      travelLift =
        moving > 0.02
          ? i === 4
            ? moving * (0.95 + 0.16 * sin(t * 10))
            : i === 3
              ? moving * 0.46 * Math.abs(sin(t * 9.5))
              : moving * 0.14 * Math.abs(sin(t * 11))
          : 0,
      baseX = poseX + swimX,
      baseY = poseY + swimY + travelLift,
      baseZ = poseZ + swimZ,
      root = inPond && !sel ? Math.atan2(-sin(swimPhase) * 0.36, cos(swimPhase) * 0.2) : rootRaw,
      sending = interact * (interactRole > 0 ? 1 : 0),
      receiving = interact * (interactRole < 0 ? 1 : 0),
      talkAmp = Math.max(speech, sending * 0.7),
      opening = talkAmp * (0.22 + 0.78 * Math.abs(sin(t * 11.5 + i))),
      stroke = sin(t * 7.6 + i * 1.3),
      fastStroke = sin(t * 13.5 + i * 0.7),
      wave = Math.max(attention, sending * 0.9, reactWave * 0.95),
      waveSwing = sin(t * 7.2 + i),
      breathRate = [1.65, 2.05, 1.45, 2.6, 1.5][i] * (1 - 0.35 * sleep + 0.32 * work),
      breath = (0.026 + 0.012 * sleep) * sin(t * breathRate + i * 1.7),
      // Elastic body bounce when working, waving for approval, hovering, cheering/reacting, or greeting a teammate.
      hop =
        work * (inEasel ? 0.068 : inBurrow ? 0.044 : 0.032) * Math.abs(sin(t * [4.8, 5.2, 7.6, 6.4, 4.2][i] + i)) +
        attention * 0.045 * Math.pow(Math.max(0, sin(t * 4.4 + i)), 2) +
        receiving * 0.038 * Math.abs(sin(t * 6.5)) +
        speech * 0.016 * Math.abs(sin(t * 5.6 + i)) +
        hover * 0.045 * (0.65 + 0.35 * sin(t * 5.2 + i)) +
        reactHop,
      blink = ((t + i * 1.63) % 4.8 < 0.13 && t > 0) || sleep > 0.55,
      ink = 0x21191b,
      white = 0xfff5dc;

    origin = [baseX, baseY, baseZ];
    // Actor coordinates are local to this fire. Positive Z is the face.
    yaw = root;
    const spread = [0.89, 1.02, 1.02, 0.69, 0.82][i];
    if (inPond) {
      // Shimmering concentric water-ripple rings around Mira while swimming in the billabong!
      const pulse = 0.88 + 0.24 * ((t * 0.7) % 1);
      const surfY = 0.024 - baseY;
      ball(
        0,
        surfY,
        0,
        spread * (sel ? 1.04 : 0.92 * pulse),
        0.006,
        0.72 * (sel ? 1.02 : pulse),
        sel ? 0x8fb872 : 0x9ad8dc,
      );
      ball(0, surfY + 0.004, 0, spread * 0.64, 0.005, 0.48, 0x3a838e);
    } else if (inPerch || moving > 0.35) {
      // Never draw a floating ground disc in mid-air while perched in the Ghost Gum tree or flying.
      ball(0, 0.015, 0, 0.001, 0.001, 0.001, 0x5c4738);
      ball(0, 0.018, 0, 0.001, 0.001, 0.001, 0x453429);
    } else if (sel) {
      ball(0, 0.018, 0, spread * 0.92, 0.007, 0.56, 0x8fb872);
      ball(0, 0.024, 0, spread * 0.78, 0.007, 0.46, 0x624d3a);
    } else {
      ball(0, 0.014, 0, spread * 0.62, 0.005, 0.38, 0x6b5340);
      ball(0, 0.018, 0, spread * 0.44, 0.005, 0.27, 0x523e30);
    }

    const size = [0.96, 1.04, 1.07, 0.99, 1.02][i],
      // Subtle expressive torso lean and head pitch/roll per state.
      leanZ = work * 0.075 + sending * 0.095 - receiving * 0.035 + sleep * 0.055,
      swayX = work * 0.025 * sin(t * 3.8 + i) + attention * 0.022 * sin(t * 3.6 + i),
      nod = speech * 0.095 * sin(t * 6.4 + i) + receiving * 0.14 * sin(t * 7.2) + sending * 0.09 * sin(t * 6.8),
      sleepDroop = sleep * (0.28 + 0.04 * sin(t * 1.1 + i)),
      tilt =
        0.38 -
        work * (i === 2 ? 0.28 + 0.06 * sin(t * 6.4) : 0.18 + 0.055 * stroke) +
        nod +
        sleepDroop -
        attention * 0.1;

    // Expressive sideways head tilt (classic Pixar / owl / quokka curiosity).
    let headRoll =
      attention * 0.16 * sin(t * 3.6 + i) + speech * 0.075 * sin(t * 2.9 + i) + sleep * 0.18 * (i % 2 === 0 ? 1 : -1);
    if (i === 0) {
      headRoll += work * 0.11 * sin(t * 2.7) + (1 - work) * 0.065 * sin(t * 1.15);
    } else if (i === 1) {
      headRoll += work * 0.13 * sin(t * 3.1) + (1 - work) * 0.07 * sin(t * 1.4 + 0.8);
    } else if (i === 2) {
      // Tuck grooves unmistakably to his headphones (readable even from behind!).
      headRoll += (0.09 + 0.14 * work) * sin(t * (work > 0.3 ? 6.4 : 2.9));
    } else if (i === 3) {
      // Pip tilts her head joyfully following her paintbrush strokes.
      headRoll += work * 0.2 * sin(t * 4.2) + (1 - work) * 0.1 * sin(t * 1.85);
    } else {
      // Moth does iconic crisp owl head tilts!
      const owlWave = sin(t * 1.25 + 0.6);
      const crisp = Math.sign(owlWave) * Math.pow(Math.abs(owlWave), 0.55);
      headRoll += (0.22 + 0.12 * work) * crisp;
    }

    function b(x: number, y: number, z: number, w: number, h: number, d: number, c: number, r = 0) {
      const lift = y > 0.32 ? hop : 0;
      const lean = y > 0.38 ? (y - 0.38) * leanZ : 0;
      const shiftX = y > 0.38 ? (y - 0.38) * swayX : 0;
      const sx = 1 - reactSquash * 0.5;
      const sy = 1 + reactSquash;
      ball(
        (x + shiftX) * size,
        (y + lift) * size,
        (z + lean) * size,
        w * size * sx,
        h * size * sy,
        d * size * sx,
        c,
        r,
      );
    }
    function head(y: number, z: number, turn = 0) {
      const zShift = z + 0.09 * work + 0.08 * sending + (y - 0.38) * leanZ;
      const yShift = y + hop + breath * 1.1 - 0.04 * work - 0.06 * sleep + hover * 0.028;
      const xShift = (y - 0.38) * swayX;
      origin = [
        baseX + xShift * size * cos(root) + zShift * size * sin(root),
        baseY + yShift * size,
        baseZ + zShift * size * cos(root) - xShift * size * sin(root),
      ];
      // Periodic curious over-the-shoulder peek for Tuck while working at his burrow so his face & headphones read!
      const burrowPeek =
        inBurrow && Math.abs(lookYaw) < 0.05 ? Math.pow(Math.max(0, sin(t * 0.65 - 0.4)), 3) * 0.62 : 0;
      const activeTurn = turn * (1 - 0.65 * sleep) + work * 0.12 * sin(t * 2.4 + i) * (i === 4 ? 1.5 : 1) + burrowPeek;
      yaw = root + activeTurn * (1 - 0.7 * interact) + lookYaw;
    }
    function f(x: number, y: number, z: number, w: number, h: number, d: number, c: number, r = 0) {
      const cr = cos(headRoll + lookYaw * 0.14),
        sr = sin(headRoll + lookYaw * 0.14);
      const rx = x * cr - y * sr;
      const ry = x * sr + y * cr;
      ball(
        rx * size,
        (ry * cos(tilt) + z * sin(tilt)) * size,
        (z * cos(tilt) - ry * sin(tilt)) * size,
        w * size,
        h * size,
        d * size,
        c,
        r + headRoll + lookYaw * 0.14,
      );
    }
    function eye(x: number, y: number, z: number, r: number, amber = false) {
      const widen = 1 + 0.08 * attention + 0.05 * receiving + 0.06 * hover + 0.08 * reactWave;
      if (amber) f(x, y, z - 0.012, r * 1.54 * widen, r * 1.52 * widen, 0.068, 0xf6ae39);
      f(x, y, z + 0.02, r * widen, blink ? 0.013 : r * 1.14 * widen, 0.059, ink);
      if (!blink) {
        f(x - 0.021, y + 0.028, z + 0.071, r * 0.31, r * 0.32, 0.013, white);
        f(x + 0.02, y - 0.031, z + 0.076, 0.009, 0.009, 0.01, 0xb88156);
      }
    }
    function mouth(y: number, z: number, w: number) {
      const gap = 0.017 + 0.076 * opening;
      f(0, y - gap * 0.45, z, w, gap, 0.025, ink);
    }
    function paw(
      s: number,
      x: number,
      y: number,
      c: number,
      tip: number,
      custom?: { dx?: number; dy?: number; dz?: number; roll?: number },
    ) {
      // Right paw (s === 1) waves high and cheerfully when asking for attention, greeting, or reacting to click!
      const isWaving = s === 1 && wave > 0.01;
      const waveY = isWaving ? wave * (0.48 + 0.06 * sin(t * 7.2 + i)) : 0;
      const waveX = isWaving ? wave * (0.14 + 0.14 * waveSwing) : 0;
      const waveZ = isWaving ? wave * 0.16 : 0;
      const waveRoll = isWaving ? wave * (-1.35 + 0.42 * waveSwing) : 0;
      const speechLift = s === 1 ? speech * (0.14 + 0.08 * sin(t * 6.2 + i)) : speech * 0.05 * sin(t * 5.1 + i);
      const hoverLift = hover * 0.05 * (s === 1 ? 1 : 0.4);
      const reach = (custom ? 0 : work * (0.22 + s * 0.1 * stroke)) + speechLift + hoverLift;
      const dx = (custom?.dx ?? 0) + waveX;
      const dy = (custom?.dy ?? 0) + waveY;
      const dz = (custom?.dz ?? 0) + waveZ;
      const extraRoll = (custom?.roll ?? 0) + waveRoll;

      // Analytical 2-bone limb IK from shoulder joint S to target paw T (keeps elbow & forearm solidly articulated!).
      const sx = s * x;
      const sy = y + 0.06;
      const sz = 0.125;
      const tx = s * (x - 0.121) + dx;
      const ty = y - 0.346 + reach + dy;
      const tz = 0.322 + reach + dz;
      const vx = tx - sx;
      const vy = ty - sy;
      const vz = tz - sz;
      const rawDist = Math.hypot(vx, vy, vz) || 0.001;
      const useIK = Boolean(custom) || isWaving || hover > 0.02 || reactActive;
      if (useIK) {
        const l1 = 0.25;
        const l2 = 0.25;
        const clamped = Math.min(l1 + l2 - 0.02, Math.max(0.12, rawDist));
        const scaleD = clamped / rawDist;
        const ptx = sx + vx * scaleD;
        const pty = sy + vy * scaleD;
        const ptz = sz + vz * scaleD;
        // Law of cosines elbow bend outward along natural anatomical pole vector.
        const bend = Math.sqrt(Math.max(0, l1 * l1 - clamped * clamped * 0.25)) * 0.65;
        const ex = (sx + ptx) * 0.5 + s * 0.095 * bend;
        const ey = (sy + pty) * 0.5 - 0.035 * bend;
        const ez = (sz + ptz) * 0.5 - 0.045 * bend;
        const segRoll = Math.atan2(ptx - sx, -(pty - sy)) * 0.68 + extraRoll * 0.35;
        b(sx, sy, sz, 0.152, 0.202, 0.158, c);
        b(ex, ey, ez, 0.143, 0.305, 0.149, c, segRoll);
        b(ptx, pty, ptz, 0.147, 0.149, 0.14, tip, segRoll * 0.65 + extraRoll * 0.25);
        return;
      }
      b(sx, sy, sz, 0.152, 0.202, 0.158, c);
      b(
        s * (x - 0.043) + dx * 0.55,
        y - 0.14 + reach * 0.5 + dy * 0.6,
        0.24 + reach * 0.55 + dz * 0.55,
        0.143,
        0.31,
        0.149,
        c,
        s * (0.25 - breath + reach * 0.85) + extraRoll,
      );
      b(tx, ty, tz, 0.147, 0.149, 0.14, tip, extraRoll * 0.6);
    }
    const sides = [-1, 1];
    if (i === 0) {
      // Koala (Po): woolly ears, pear-shaped nose, pale chest, green bandana & expressive conducting paws
      const rust = 0xbb593d,
        peach = 0xe18859,
        cream = 0xffe5c1;
      b(0, 0.695, 0, 0.545 * (1 - breath * 0.4), 0.642 * (1 + breath * 0.65), 0.452, rust);
      b(0, 0.635, 0.238, 0.38, 0.524 * (1 + breath * 0.55), 0.26, cream);
      for (const s of sides) {
        b(0.4 * s, 0.253, 0.216, 0.244, 0.221, 0.279, rust);
        b(0.4 * s, 0.255, 0.411, 0.155, 0.144, 0.11, 0x6a372e);
        for (let k = -1; k <= 1; k++) b(0.406 * s + k * 0.082, 0.375, 0.462, 0.039, 0.049, 0.039, 0x713a32);
        // Po traces routes on the map desk with his right paw while steadying parchment with his left!
        const conduct =
          work > 0.01
            ? inDesk
              ? s < 0
                ? {
                    dx: work * 0.04 * sin(t * 1.8),
                    dy: work * (0.14 + 0.03 * sin(t * 3.2)),
                    dz: work * 0.26,
                    roll: -work * 0.28,
                  }
                : {
                    dx: work * (0.14 * cos(t * 3.4)),
                    dy: work * (0.22 + 0.11 * sin(t * 6.8)),
                    dz: work * (0.28 + 0.08 * sin(t * 3.4)),
                    roll: work * (0.38 + 0.22 * sin(t * 3.4)),
                  }
              : {
                  dx: s * work * 0.11 * cos(t * 4.4 + s),
                  dy: work * (0.26 + 0.16 * sin(t * 4.4 + (s > 0 ? 0 : 1.9))),
                  dz: work * (0.24 + 0.09 * cos(t * 4.4 + s)),
                  roll: s * work * (0.45 + 0.3 * sin(t * 4.4 + s)),
                }
            : undefined;
        paw(s, 0.483, 0.82, 0xd76946, 0x873d2a, conduct);
      }
      b(0, 1.04, 0, 0.55, 0.159, 0.472, 0x354b2a);
      for (const s of sides)
        b(s * 0.094, 0.837, 0.483, 0.083, 0.218, 0.047, 0x54632d, s * (0.4 + 0.08 * sin(t * 3.5 + s)));
      head(1.429, 0.019, 0.16 * sin(t * 1.16));
      for (const s of sides) {
        // Expressive asymmetric ear wiggles (perk up on attention/work, droop when sleepy).
        const e = 0.228 + 0.055 * sin(3.2 * t + (s > 0 ? 0 : 1.4)) + 0.045 * (attention + receiving) - 0.05 * sleep;
        f(s * 0.646, e, -0.025, 0.412, 0.448, 0.236, 0x773929);
        f(s * 0.634, e, 0.068, 0.376, 0.396, 0.196, peach);
        for (let j = 0; j < 10; j++) {
          const u = j * 0.628;
          f(s * (0.661 + 0.304 * cos(u)), e + 0.335 * sin(u), 0.113, 0.079, 0.114, 0.073, peach, s * u);
        }
        f(s * 0.654, e, 0.176, 0.289, 0.314, 0.137, cream);
        f(s * 0.62, e - 0.017, 0.224, 0.213, 0.231, 0.11, 0xf4bc91);
      }
      f(0, 0, 0, 0.655, 0.563, 0.534, 0xd76946);
      for (const s of sides) {
        f(s * 0.328, -0.109, 0.272, 0.298, 0.225, 0.2, 0xe07950);
        eye(s * 0.279, 0.038, 0.487, 0.101);
        f(
          s * 0.278,
          0.204 + 0.025 * (attention + receiving),
          0.462,
          0.085,
          0.017,
          0.034,
          0x793c2b,
          -s * (0.12 - 0.14 * work),
        );
      }
      f(0, -0.21, 0.413, 0.3, 0.208, 0.173, cream);
      mouth(-0.253, 0.593, 0.124);
      f(0, -0.004, 0.559, 0.169, 0.237, 0.144, 0x261f21);
      f(-0.039, 0.084, 0.684, 0.05, 0.056, 0.024, 0x655251);
    } else if (i === 1) {
      // Platypus (Mira): streamlined body, expressive paddle tail, field satchel & hinged bill
      const coat = 0x70412e,
        bill = 0x453b43;
      const tailRate = 2.4 + work * 3.8 + attention * 4.2 + speech * 2.0 - sleep * 1.4;
      const tailWag = (0.14 + work * 0.18 + attention * 0.22 - sleep * 0.1) * sin(t * tailRate);
      b(0.782, 0.292 + breath + tailWag * 0.22, -0.366 + tailWag * 0.28, 0.648, 0.174, 0.354, 0x532f26, 0.17 + tailWag);
      b(0.863, 0.354 + tailWag * 0.24, -0.355 + tailWag * 0.28, 0.508, 0.095, 0.31, 0x794632, 0.18 + tailWag * 0.9);
      b(0, 0.618, -0.064, 0.561 * (1 - breath * 0.35), 0.546 * (1 + breath * 0.6), 0.692, coat);
      b(0, 0.56, 0.341, 0.421, 0.415, 0.317, 0xe5b883);
      const satchelJostle = work * 0.035 * sin(t * 5.2);
      b(-0.092, 0.734, 0.543, 0.08, 0.526, 0.064, 0xffcf84, -0.765);
      b(-0.54, 0.484 + satchelJostle, 0.343, 0.25, 0.234, 0.141, 0xdb9c58, satchelJostle * 1.2);
      b(-0.54, 0.52 + satchelJostle, 0.48, 0.11, 0.092, 0.03, 0xf1c078);
      for (const s of sides) {
        b(s * 0.485, 0.23, 0.27, 0.243, 0.125, 0.279, bill);
        for (let j = -1; j <= 1; j++) {
          b(s * 0.53 + 0.138 * j, 0.16, 0.456 - 0.028 * Math.abs(j), 0.105, 0.077, 0.213, 0x584850);
          b(s * 0.53 + 0.138 * j, 0.154, 0.621 - 0.028 * Math.abs(j), 0.036, 0.029, 0.064, 0xb79a80);
        }
        // When swimming in the billabong, smooth alternating breaststroke paddle IK! Otherwise sketches briskly.
        const designMotion =
          work > 0.01
            ? inPond
              ? {
                  dx: s * work * (0.16 + 0.1 * sin(t * 4.2 + (s > 0 ? 0 : 1.6))),
                  dy: work * (0.04 + 0.06 * cos(t * 4.2 + (s > 0 ? 0 : 1.6))),
                  dz: work * (0.24 + 0.12 * cos(t * 4.2 + (s > 0 ? 0 : 1.6))),
                  roll: s * work * (0.42 + 0.25 * sin(t * 4.2 + (s > 0 ? 0 : 1.6))),
                }
              : s < 0
                ? {
                    dx: work * 0.08 * sin(t * 5.2),
                    dy: work * (0.14 + 0.09 * sin(t * 5.2)),
                    dz: work * (0.2 + 0.08 * cos(t * 5.2)),
                    roll: -work * (0.35 + 0.25 * sin(t * 5.2)),
                  }
                : {
                    dx: work * (0.12 * sin(t * 6.4)),
                    dy: work * (0.26 + 0.14 * cos(t * 6.4)),
                    dz: work * (0.28 + 0.1 * sin(t * 6.4)),
                    roll: work * (0.5 + 0.32 * sin(t * 6.4)),
                  }
            : undefined;
        paw(s, 0.517, 0.703, 0x784430, bill, designMotion);
      }
      head(1.121, 0.23, 0.15 * sin(t * 1.7));
      f(0, 0.05, 0, 0.557, 0.497, 0.532, 0x855035);
      f(0, 0.19, -0.013, 0.463, 0.414, 0.419, 0x895438);
      for (const s of sides) {
        f(s * 0.287, 0.1, 0.394, 0.168, 0.17, 0.1, 0x573326);
        eye(s * 0.295, 0.098, 0.471, 0.079);
        f(
          s * 0.275,
          0.253 + 0.026 * (attention + receiving),
          0.405,
          0.114,
          0.022,
          0.037,
          0xbf8352,
          s * (0.21 - 0.12 * work),
        );
      }
      f(0, -0.133, 0.521, 0.481, 0.17, 0.282, 0x342b34);
      f(0, -0.161 - 0.152 * opening, 0.782, 0.468, 0.099, 0.395, 0x392d36);
      f(0, -0.117 - 0.073 * opening, 0.844, 0.43, 0.045 + 0.066 * opening, 0.322, 0x231820);
      f(0, -0.042, 0.776, 0.507, 0.112, 0.432, 0x655765);
      for (const s of sides) f(0.213 * s, 0.042, 1.01, 0.043, 0.025, 0.053, 0x271f2b);
    } else if (i === 2) {
      // Wombat (Tuck): sturdy barrel body, studio headphones, laptop & fast alternating typing paws!
      const fur = 0x907260,
        chin = 0xd6ac85;
      b(0, 0.564, -0.07, 0.821 * (1 - breath * 0.3), 0.526 * (1 + breath * 0.6), 0.638, fur);
      b(0, 0.528, 0.281, 0.65, 0.424, 0.33, chin);
      for (const s of sides) {
        b(0.563 * s, 0.249, 0.044, 0.324, 0.214, 0.327, 0x66483e);
        // Rapid alternating laptop typing right over his keyboard, with visible shoulder rhythm from behind!
        const keyPress = Math.max(0, s * fastStroke);
        const typing =
          work > 0.01
            ? {
                dx: -s * work * (0.2 - 0.06 * keyPress),
                dy: work * (0.18 + 0.16 * keyPress),
                dz: work * (0.34 + 0.08 * keyPress),
                roll: s * work * (0.58 + 0.3 * keyPress),
              }
            : undefined;
        paw(s, 0.666, 0.57 + work * 0.045 * keyPress, fur, 0x604137, typing);
        for (let k = -1; k <= 1; k++) b(s * 0.544 + k * 0.075, 0.192, 0.454, 0.034, 0.043, 0.091, 0xdcc3a1);
      }
      // Laptop slightly lifts/tilts forward when Tuck codes, and activity dot subtly breathes!
      const lapLift = work * 0.045;
      const lapPulse = 1 + work * 0.28 * (0.5 + 0.5 * sin(t * 8.5));
      b(0, 0.357 + lapLift, 0.599, 0.426, 0.201, 0.054, 0x494c49);
      b(0, 0.37 + lapLift, 0.651, 0.393, 0.17, 0.011, 0x959995);
      b(0, 0.371 + lapLift, 0.674, 0.052 * lapPulse, 0.056 * lapPulse, 0.022, 0xe1ede4);
      head(1.042, 0.077, 0.08 * sin(t * 0.95));
      f(0, 0.079, -0.079, 0.705, 0.528, 0.486, 0x463333);
      for (const s of sides) {
        f(s * 0.504, 0.385, 0, 0.176, 0.174, 0.113, fur, s * 0.51);
        f(s * 0.503, 0.402, 0.063, 0.117, 0.109, 0.074, 0x603f35);
      }
      f(0, 0, 0, 0.719, 0.469, 0.541, fur);
      for (const s of sides) {
        f(s * 0.373, -0.079, 0.123, 0.347, 0.315, 0.364, 0xa88469);
        f(s * 0.705, 0.042, 0.008, 0.13, 0.269, 0.221, 0x372d2b);
        f(s * 0.791, 0.041, 0.055, 0.075, 0.19, 0.168, 0x5a5350);
        eye(s * 0.373, 0.046, 0.44, 0.067);
        f(
          s * 0.354,
          0.138 + 0.025 * (attention + receiving),
          0.44,
          0.151,
          0.035,
          0.044,
          0x64483a,
          s * (0.126 - 0.15 * work),
        );
      }
      f(0, -0.123, 0.441, 0.394, 0.268, 0.205, chin);
      mouth(-0.235, 0.628, 0.12);
      f(0, -0.017, 0.596, 0.24, 0.142, 0.121, 0x43302e);
      for (const s of sides) f(s * 0.118, -0.043, 0.7, 0.045, 0.03, 0.02, ink);
    } else if (i === 3) {
      // Quokka (Pip): swishing tapering tail, alert ears, LIVE PAINTING brush + painter's palette!
      const honey = 0xc87b39,
        light = 0xffdfa1;
      const tailSpeed = 3.2 + work * 2.6 + attention * 3.0 - sleep * 1.8;
      const tailAmp = 0.08 + work * 0.09 + attention * 0.11 - sleep * 0.05;
      for (let j = 0; j < 16; j++) {
        const u = j / 15;
        b(
          -0.29 - 0.82 * u,
          0.145 + 0.224 * u * u + tailAmp * u * sin(t * tailSpeed - u * 3.2),
          -0.14 + 0.134 * sin(u * 4 + t * (0.8 + work * 1.4)),
          0.094 - 0.053 * u,
          0.076 - 0.041 * u,
          0.074 - 0.031 * u,
          0x804320,
        );
      }
      b(0, 0.687, 0, 0.386, 0.642, 0.34, honey);
      b(0, 0.704, 0.193, 0.275, 0.51, 0.192, light);

      // Compute Pip's expressive painting cycle: sweeps figure-8 strokes across the easel canvas, then periodically
      // dips her brush smoothly across to her right-paw palette to pick up fresh paint!
      const dipCycle = (t * 0.24) % 1;
      const dipAmt = work * (dipCycle > 0.78 ? Math.sin(((dipCycle - 0.78) / 0.22) * Math.PI) : 0);
      const strokeX = work * (0.14 * sin(t * 4.2)) + speech * 0.05 * sin(t * 5.0);
      const strokeY = work * (0.18 + 0.1 * sin(t * 8.4)) + speech * 0.08 * Math.abs(sin(t * 5.0)) - sleep * 0.08;
      const strokeZ = work * (0.16 + 0.06 * cos(t * 4.2));
      const brushX = strokeX * (1 - dipAmt) + 0.26 * dipAmt;
      const brushY = strokeY * (1 - dipAmt) + 0.08 * dipAmt;
      const brushZ = strokeZ * (1 - dipAmt) + 0.12 * dipAmt;
      const brushTilt =
        0.24 + work * (0.38 * cos(t * 4.2)) * (1 - dipAmt) - 0.55 * dipAmt + speech * 0.14 * sin(t * 5.0);

      const palX = work * (-0.04 + 0.03 * cos(t * 2.1)) - 0.06 * dipAmt;
      const palY = work * (0.09 + 0.035 * sin(t * 4.2)) + 0.05 * dipAmt - sleep * 0.08;
      const palZ = work * 0.1 + 0.04 * dipAmt;
      const palRoll = 0.26 + work * (0.12 * sin(t * 2.1)) - 0.24 * dipAmt;

      for (const s of sides) {
        b(s * 0.32, 0.382, 0, 0.228, 0.351, 0.294, 0xad5f2c, -s * 0.32);
        b(s * 0.318, 0.165, 0.269, 0.162, 0.127, 0.396, 0x703b24);
        const paintPaw =
          work > 0.01
            ? s < 0
              ? { dx: brushX, dy: brushY, dz: brushZ, roll: -brushTilt * 0.6 }
              : { dx: palX, dy: palY, dz: palZ, roll: palRoll * 0.45 }
            : undefined;
        paw(s, 0.311, 0.896, honey, 0x713a24, paintPaw);
      }
      // Exact left & right paw tip centers (matching paw(s, 0.311, 0.896) so props stay 100% physically gripped!).
      const leftSpeech = speech * 0.05 * sin(t * 5.1 + i);
      const rightSpeech = speech * (0.14 + 0.08 * sin(t * 6.2 + i));
      const lpX = -0.19 + (work > 0.01 ? brushX : 0);
      const lpY = 0.55 + leftSpeech + (work > 0.01 ? brushY : 0);
      const lpZ = 0.322 + leftSpeech + (work > 0.01 ? brushZ : 0);
      const rpX = 0.19 + (work > 0.01 ? palX : 0) + (wave > 0.01 ? wave * (0.14 + 0.14 * waveSwing) : 0);
      const rpY =
        0.55 + rightSpeech + (work > 0.01 ? palY : 0) + (wave > 0.01 ? wave * (0.48 + 0.06 * sin(t * 7.2 + i)) : 0);
      const rpZ = 0.322 + rightSpeech + (work > 0.01 ? palZ : 0) + (wave > 0.01 ? wave * 0.16 : 0);

      // Paintbrush shaft passes straight through her closed left paw (zero floating gap from any camera angle!).
      const bx = lpX - 0.14 * sin(brushTilt);
      const by = lpY + 0.14 * cos(brushTilt);
      const bz = lpZ + 0.045;
      b(bx, by, bz, 0.032, 0.36, 0.034, 0x5f3b22, brushTilt);
      b(bx - 0.34 * sin(brushTilt), by + 0.34 * cos(brushTilt), bz, 0.066, 0.112, 0.068, 0x269786, brushTilt);
      // Painter's palette + 3 paint dabs stay physically anchored on her right paw!
      const px = rpX + 0.07;
      const py = rpY + 0.03;
      const pz = rpZ + 0.065;
      b(px, py, pz, 0.228, 0.195, 0.058, 0xffc568, palRoll);
      for (let j = 0; j < 3; j++)
        b(
          px - 0.114 + j * 0.112,
          py + 0.008 + 0.062 * sin(j * 2),
          pz + 0.058,
          0.05,
          0.048,
          0.022,
          [0xd63824, 0x168676, 0x4277bd][j],
        );
      head(1.392, 0.012, 0.2 * sin(t * 2.1) + work * 0.18 * sin(t * 4.2));
      for (const s of sides) {
        const earDance = 0.12 * sin(t * (4.2 + work * 3.0) + (s > 0 ? 0 : 1.1));
        const r = -s * (0.313 + earDance - 0.14 * (attention + receiving) + 0.24 * sleep);
        f(s * 0.34, 0.432, 0, 0.18, 0.292, 0.13, 0x854626, r);
        f(s * 0.341, 0.447, 0.065, 0.127, 0.22, 0.088, 0xffbe82, r);
      }
      f(0, 0.033, 0, 0.486, 0.472, 0.439, honey);
      for (const s of sides) {
        f(s * 0.242, -0.097, 0.164, 0.242, 0.209, 0.226, 0xe89f53);
        eye(s * 0.202, 0.051, 0.376, 0.086);
        f(s * 0.119, -0.128, 0.39, 0.186, 0.143, 0.168, light);
      }
      f(0, -0.202, 0.372, 0.191, 0.149, 0.159, light);
      mouth(-0.203, 0.539, 0.089);
      for (const s of sides) f(s * 0.09, -0.185, 0.541, 0.061, 0.015, 0.018, ink, s * 0.51);
      f(0, -0.074, 0.529, 0.084, 0.069, 0.065, ink);
    } else {
      // Owl (Moth): perched sentinel with articulated 5-feather wings, expressive brows & iconic owl head-tilts!
      const slate = 0x585254,
        ash = 0x9c9083,
        cream = 0xe9d9ba;
      // Hide the portable log completely when perched on the real Ghost Gum tree branch or flying!
      const perchScale = moving > 0.12 || inPerch ? 0.001 : 1;
      const perchCol = 0x64432c;
      const perchEnd = 0xae7751;
      ball(0, 0.301, 0.03, 0.941 * perchScale, 0.136 * perchScale, 0.152 * perchScale, perchCol, 0.035);
      for (const s of sides)
        ball(s * 0.84 * perchScale, 0.33, 0.033, 0.103 * perchScale, 0.133 * perchScale, 0.153 * perchScale, perchEnd);
      b(0, 0.884, 0, 0.46 * (1 - breath * 0.3), 0.658 * (1 + breath * 0.55), 0.407, ash);
      b(0, 0.855, 0.186, 0.349, 0.552, 0.241, cream);
      for (const s of sides) {
        // Keep Moth's talons firmly planted gripping the Ghost Gum perch bough (foot-locked perch IK!).
        const talonY = inPerch ? 0.395 - hop * 0.85 : 0.395;
        for (let j = -1; j <= 1; j++) b(s * 0.21 + j * 0.073, talonY, 0.152, 0.043, 0.098, 0.071, 0x84684b);
        // Articulated bird wings: wide dramatic wingbeats while flying to the Ghost Gum branch, gentle preening when perched!
        const baseFlap =
          0.19 -
          sleep * 0.09 +
          moving * (0.72 + 0.44 * sin(t * 14)) +
          work *
            (inPerch ? 0.18 + 0.1 * sin(t * 2.8 + (s > 0 ? 0 : 0.7)) : 0.34 + 0.18 * sin(t * 4.6 + (s > 0 ? 0 : 0.7))) +
          wave * (0.58 + 0.26 * sin(t * 7.2)) +
          receiving * (0.28 + 0.12 * sin(t * 6.5)) +
          speech * (0.14 + 0.1 * sin(t * 5.8 + s));
        for (let j = 0; j < 5; j++) {
          const featherFlap = baseFlap + j * (0.045 * work + 0.07 * wave + 0.09 * moving);
          const length = 0.25 + j * 0.057;
          b(
            s * (0.367 + sin(featherFlap) * length),
            1.124 - cos(featherFlap) * length + j * 0.017,
            0.17 - j * 0.061,
            0.143,
            0.394,
            0.133,
            j % 2 ? 0x796e65 : slate,
            s * featherFlap,
          );
        }
        for (let k = 0; k < 3; k++)
          b(s * (0.071 + 0.081 * k), 0.804 + 0.086 * k, 0.416 - 0.021 * k, 0.033, 0.102, 0.024, 0xb39e83, s * 0.49);
      }
      // Owls turn their heads widely and deliberately!
      const owlLook = 0.42 * sin(t * 0.94) + work * 0.2 * sin(t * 2.4);
      head(1.553, 0, owlLook);
      f(0, 0, 0, 0.638, 0.497, 0.454, slate);
      for (const s of sides) {
        for (let j = 0; j < 6; j++) {
          f(
            s * (0.478 - 0.033 * j),
            -0.102 + j * 0.074,
            0.02,
            0.292,
            0.109,
            0.212,
            j % 2 ? ash : slate,
            s * (0.46 - 0.19 * j),
          );
          f(
            s * (0.045 + j * 0.049),
            0.342 + 0.025 * (attention + receiving),
            0.024,
            0.059,
            0.231 - 0.014 * j,
            0.113,
            j % 2 ? 0xbdb1a0 : ash,
            -s * (0.24 + j * 0.12),
          );
        }
        f(s * 0.256, -0.046, 0.274, 0.342, 0.316, 0.211, cream);
        f(s * 0.248, 0.051, 0.422, 0.203, 0.183, 0.069, 0x443c39);
        eye(s * 0.246, 0.043, 0.488, 0.103, true);
        const browShift = 0.028 * (attention + receiving) - 0.022 * work;
        const browTilt = 0.29 - 0.1 * work + 0.08 * attention;
        f(s * 0.288, 0.204 + browShift, 0.503, 0.337, 0.072, 0.084, slate, s * browTilt);
        f(s * 0.282, 0.286 + browShift, 0.441, 0.399, 0.047, 0.076, 0xcfc2ab, s * (browTilt - 0.003));
      }
      f(0, -0.166 - 0.147 * opening, 0.521, 0.203, 0.064, 0.15, 0x483d3a);
      f(0, -0.142 - 0.071 * opening, 0.564, 0.168, 0.044 + 0.077 * opening, 0.109, ink);
      f(0, -0.077, 0.528, 0.221, 0.081, 0.16, 0x796356);
      f(0, -0.124, 0.654, 0.088, 0.082, 0.069, 0xb89463);
    }
  }
  if (!customScenery) {
    // Layered organic campfire flames: warm amber outer tongues + tall bright golden core.
    for (let j = 0; j < 8; j++) {
      const inner = j >= 4;
      const u = t * (inner ? 7.4 : 5.6) + j * 1.9;
      const rad = inner ? 0.11 : 0.25;
      const ang = j * 1.57 + 0.4 * sin(t * 2.1 + j);
      ball(
        rad * cos(ang),
        (inner ? 0.56 : 0.42) + 0.11 * sin(u),
        rad * sin(ang),
        inner ? 0.14 : 0.19,
        (inner ? 0.46 : 0.34) + 0.13 * cos(u),
        inner ? 0.13 : 0.17,
        inner ? (j % 2 ? 0xffe47a : 0xffc844) : j % 2 ? 0xff6e1f : 0xff942e,
        0.2 * sin(u + j),
      );
    }
    // Delicate rising campfire sparks that smoothly taper off as they drift upward.
    for (let j = 0; j < 20; j++) {
      const f = (t * 0.48 + j * 0.37) % 1;
      const fade = Math.sin(f * Math.PI);
      const sz = (0.013 + (j % 3) * 0.005) * fade;
      ball(
        0.32 * cos(j * 4) + f * 0.28 * sin(t * 2.6 + j),
        0.74 + f * 1.85,
        0.31 * sin(j * 6) + f * 0.18 * cos(t * 2.1 + j),
        sz,
        sz * 1.55,
        sz,
        j % 2 ? 0xffe680 : 0xffb347,
      );
    }
    if (tents?.length === 2)
      for (let j = 0; j <= 28; j++) {
        const { x, y, z } = stringLight(tents, j / 28);
        ball(x, y - 0.05 + 0.04 * sin(t * 2 + j * 0.54), z, 0.071, 0.098, 0.071, 0xffe287);
      }
    // Only 8 subtle, tiny fireflies tucked out near the bush perimeter (never cluttering the clearing).
    for (let j = 0; j < 8; j++) {
      const ang = j * 0.785 + 0.4 + t * (0.06 + (j % 3) * 0.015);
      const rad = 6.2 + (j % 4) * 0.55 + 0.3 * sin(t * 0.6 + j);
      const glow = 0.01 + 0.01 * (0.5 + 0.5 * sin(t * 2.0 + j * 2.1));
      ball(rad * cos(ang), 1.45 + 0.55 * sin(t * 0.75 + j * 1.5), rad * sin(ang), glow, glow, glow, 0xffe080);
    }
  }
  crew.forEach(({ name }, slot) => {
    if (name) {
      const i = species.indexOf(name);
      if (i >= 0) model(i, t, slot);
    }
  });
  return new Float32Array(instances);
}

export interface CampHandoffArc {
  fromX: number;
  fromY: number;
  fromZ: number;
  toX: number;
  toY: number;
  toZ: number;
  progress: number;
  tone?: 'gold' | 'jade' | 'ember';
}

export interface CampSparkBurst {
  x: number;
  y: number;
  z: number;
  age: number;
  tone?: 'gold' | 'jade' | 'ember';
}

export interface CampEffectsOptions {
  dusk?: number;
  compact?: boolean;
  festoons?: readonly {
    a: readonly [number, number, number];
    b: readonly [number, number, number];
    sag: number;
    bulbs: number;
  }[];
}

// Lightweight 3D WebGL2 ambient & interactive effects batch (festoon fairy-light bulbs, ambient fireflies,
// continuous campfire sparks, billycan steam, burrow chimney smoke, waterfall mist, stoked embers, 3D parabolic
// firefly handoff arcs, and sparkle bursts) rendered separately so deterministic crewMesh tests stay exact!
export function campEffects(
  t: number,
  stoke = 0,
  handoffs: readonly CampHandoffArc[] = [],
  bursts: readonly CampSparkBurst[] = [],
  options?: CampEffectsOptions,
) {
  const out: number[] = [];
  const { sin, cos, PI } = Math;
  const duskAmt = options?.dusk ?? 0.85;
  const compact = options?.compact ?? false;
  function mote(x: number, y: number, z: number, r: number, color: number, stretch = 1) {
    if (r <= 0.002) return;
    out.push(
      x,
      y,
      z,
      r,
      r * stretch,
      r,
      ((color >> 16) & 255) / 255,
      ((color >> 8) & 255) / 255,
      (color & 255) / 255,
      0,
      0,
    );
  }
  // 0. Living ambient Outback camp atmosphere (festoon bulbs, fireflies, hearth embers, steam, chimney smoke, waterfall mist!).
  if (options) {
    // 0a. Continuous gentle hearth embers + swinging billycan steam pearls.
    for (let j = 0; j < 10; j++) {
      const f = (t * 0.42 + j * 0.137) % 1;
      const env = sin(f * PI);
      const ang = j * 2.399 + f * 2.6 + t * 0.5;
      const spread = 0.12 + f * 0.62;
      mote(
        cos(ang) * spread,
        0.58 + f * (2.15 + (j % 3) * 0.35),
        sin(ang) * spread,
        (0.017 + (j % 2) * 0.008) * env,
        j % 3 === 0 ? 0xfff0a4 : j % 2 ? 0xffcb52 : 0xff8a2c,
        1.45,
      );
    }
    const steamCol = duskAmt > 0.3 ? 0xb4b0b8 : 0xe4dfd6;
    for (let j = 0; j < 5; j++) {
      const f = (t * 0.34 + j * 0.2) % 1;
      const env = sin(f * PI);
      mote(
        0.04 * sin(t * 1.8 + j * 1.9) + f * 0.14,
        1.54 + f * 0.88,
        0.03 * cos(t * 1.4 + j * 2.2),
        (0.024 + f * 0.032) * env,
        steamCol,
        0.92,
      );
    }
    if (compact) {
      // 0b. Warm glowing Edison bulbs suspended cleanly along the catenary festoon cables!
      const bulbCol = duskAmt > 0.25 ? 0xffdc72 : 0xefe2c2;
      const bulbR = duskAmt > 0.25 ? 0.058 : 0.044;
      for (const span of options.festoons ?? []) {
        for (let b = 1; b <= span.bulbs; b++) {
          const u = b / (span.bulbs + 1);
          const sway = 0.018 * sin(t * 1.5 + b * 0.9 + span.a[0]);
          const bx = span.a[0] + (span.b[0] - span.a[0]) * u + sway;
          const by = span.a[1] + (span.b[1] - span.a[1]) * u - sin(u * PI) * span.sag - 0.05;
          const bz = span.a[2] + (span.b[2] - span.a[2]) * u + sway * 0.5;
          mote(bx, by, bz, bulbR * (0.94 + 0.06 * sin(t * 3.2 + b * 1.7)), bulbCol, 1.15);
        }
      }
      // 0c. Delicate warm chimney smoke wisps curling lazily out of Tuck's hillside stone chimney (-8.55, 1.98, 3.95)!
      const smokeCol = duskAmt > 0.3 ? 0x9c98a4 : 0xd4cdc4;
      for (let j = 0; j < 6; j++) {
        const f = (t * 0.26 + j * 0.166) % 1;
        const env = sin(f * PI);
        mote(
          -8.55 + f * 0.48 + 0.08 * sin(t * 1.4 + j * 1.5),
          1.98 + f * 1.32,
          3.95 - f * 0.2 + 0.06 * cos(t * 1.1 + j * 1.7),
          (0.038 + f * 0.058) * env,
          smokeCol,
          0.9,
        );
      }
    }
    // 0d. 18 Ambient meandering Outback golden fireflies (Dusk/Night) or warm sunlit pollen motes (Morning)!
    const fireflyZones: readonly [number, number, number, number][] = [
      [7.75, 0.95, 3.65, 3.1],
      [8.55, 1.65, -3.95, 2.5],
      [-8.15, 1.35, 4.15, 2.6],
      [-7.85, 1.35, -1.95, 2.4],
      [0.85, 1.65, -6.25, 2.5],
      [-2.85, 1.25, 6.85, 3.0],
      [3.25, 1.05, 6.65, 2.8],
      [-11.2, 1.6, -3.4, 2.8],
      [11.4, 1.4, 0.8, 2.8],
    ];
    for (let j = 0; j < 18; j++) {
      const [zx, zy, zz, rad] = fireflyZones[j % fireflyZones.length];
      const phase = j * 1.73;
      const spd = 0.28 + (j % 4) * 0.09;
      const pulse = 0.38 + 0.62 * (0.5 + 0.5 * sin(t * (1.8 + (j % 3) * 0.6) + phase * 2.1));
      const fx = zx + cos(t * spd + phase) * rad * (0.55 + 0.35 * sin(t * 0.21 + j));
      const fz = zz + sin(t * spd * 0.85 + phase * 1.3) * rad * 0.72;
      const fy = zy + 0.38 * sin(t * 0.95 + phase);
      const fCol = duskAmt > 0.2 ? (j % 3 === 0 ? 0xffe878 : 0xffd258) : 0xfff0aa;
      const fSize = (duskAmt > 0.2 ? 0.036 : 0.022) * pulse;
      mote(fx, fy, fz, fSize, fCol, 1.0);
    }
  }
  // 1. Stoked campfire extra flame tongues & spiraling golden sparks!
  if (stoke > 0.02) {
    const s = Math.min(1.4, stoke);
    for (let j = 0; j < 4; j++) {
      const a = j * 1.57 + t * 4.2;
      const rad = 0.16 * s;
      mote(
        rad * cos(a),
        0.72 + 0.36 * s + 0.14 * sin(t * 11 + j * 1.9),
        rad * sin(a),
        0.13 * s,
        j % 2 ? 0xffe888 : 0xff9f34,
        2.3,
      );
    }
    for (let j = 0; j < 26; j++) {
      const f = (t * 1.25 + j * 0.29) % 1;
      const fade = sin(f * PI) * Math.min(1, s * 1.15);
      const ang = j * 2.399 + f * 3.8;
      const spread = 0.18 + f * (0.95 + (j % 4) * 0.22);
      mote(
        cos(ang) * spread,
        0.65 + f * (2.6 + (j % 3) * 0.65),
        sin(ang) * spread,
        (0.022 + (j % 3) * 0.009) * fade,
        j % 3 === 0 ? 0xfff0a8 : j % 2 ? 0xffd058 : 0xff8a2b,
        1.6,
      );
    }
  }
  // 2. 3D parabolic glowing firefly messenger arcs for campfire dispatch fan-outs & agent-to-agent handoffs!
  for (const arc of handoffs) {
    const p = Math.max(0, Math.min(1, arc.progress));
    const ease = p * p * (3 - 2 * p);
    const isDispatch = arc.tone === 'ember' || arc.tone === 'gold';
    const trailCount = isDispatch ? 11 : 8;
    const arcLift = isDispatch ? 2.55 : 2.15;
    for (let k = 0; k < trailCount; k++) {
      const u = Math.max(0, ease - k * (isDispatch ? 0.036 : 0.042));
      const fade = (1 - k / trailCount) * Math.min(1, p * 7) * Math.min(1, (1 - p) * 5.5);
      const px = arc.fromX + (arc.toX - arc.fromX) * u;
      const pz = arc.fromZ + (arc.toZ - arc.fromZ) * u;
      const py =
        arc.fromY +
        (arc.toY - arc.fromY) * u +
        (isDispatch ? 0.85 : 1.25) +
        sin(u * PI) * arcLift +
        (k > 0 ? 0.09 * sin(t * 10 + k * 1.7) : 0);
      const size =
        (k === 0 ? (isDispatch ? 0.115 : 0.095) : (isDispatch ? 0.064 : 0.056) * (1 - k / (trailCount + 1))) * fade;
      const col = isDispatch
        ? k === 0
          ? 0xfff4b0
          : k % 2
            ? 0xffc854
            : 0xff9238
        : k === 0
          ? 0xfff0a2
          : k % 2
            ? 0xffcf64
            : 0xa6d884;
      mote(px, py, pz, size, col, k === 0 ? 1.2 : 1.0);
    }
    // Gentle arrival sparkle bloom around recipient when the messenger lands!
    if (p > 0.76) {
      const bloom = (p - 0.76) / 0.24;
      const env = sin(bloom * PI);
      const count = isDispatch ? 10 : 8;
      for (let j = 0; j < count; j++) {
        const a = (j * 2 * PI) / count + bloom * 1.6;
        const rad = 0.24 + bloom * (isDispatch ? 0.98 : 0.85);
        mote(
          arc.toX + cos(a) * rad,
          arc.toY + 1.15 + bloom * 1.05 + 0.12 * sin(j * 2),
          arc.toZ + sin(a) * rad,
          (isDispatch ? 0.052 : 0.046) * env,
          j % 2 ? 0xffe484 : 0xa6c084,
        );
      }
    }
  }
  // 3. Cheer / approval / click celebration sparkle bursts around critters!
  for (const b of bursts) {
    if (b.age < 0 || b.age > 1.35) continue;
    const u = b.age / 1.35;
    const env = sin(u * PI);
    for (let j = 0; j < 10; j++) {
      const a = (j * 2 * PI) / 10 + u * 2.1;
      const rad = 0.22 + u * (0.78 + (j % 3) * 0.16);
      const py = b.y + 0.95 + u * (1.35 + (j % 3) * 0.24) - u * u * 0.35;
      const col =
        b.tone === 'ember'
          ? j % 2
            ? 0xffe682
            : 0xff9434
          : b.tone === 'jade'
            ? j % 2
              ? 0xb8d892
              : 0xffe682
            : j % 2
              ? 0xffe480
              : 0xf6b898;
      mote(b.x + cos(a) * rad, py, b.z + sin(a) * rad, (0.042 + (j % 2) * 0.014) * env, col, 1.2);
    }
  }
  return new Float32Array(out);
}

export interface WorldCampSignal {
  x: number;
  z: number;
  active: number;
  attention: number;
  hovered?: boolean;
}

// World-space living Outback atmosphere: campfire smoke for active camps, subtle lanterns for pending attention, and wheeling cockatoo flocks.
export function worldEffects(t: number, camps: readonly WorldCampSignal[], duskAmt: number, overview: boolean) {
  const out: number[] = [];
  const { sin, cos, PI } = Math;

  function ellip(
    x: number,
    y: number,
    z: number,
    rx: number,
    ry: number,
    rz: number,
    color: number,
    yaw = 0,
    roll = 0,
  ) {
    if (rx <= 0.002 && ry <= 0.002) return;
    out.push(
      x,
      y,
      z,
      rx,
      ry,
      rz,
      ((color >> 16) & 255) / 255,
      ((color >> 8) & 255) / 255,
      (color & 255) / 255,
      yaw,
      roll,
    );
  }

  // 1. Diegetic camp plumes (campfire smoke for active camps + warm rose-coral lantern for pending approvals/feedback).
  if (overview) {
    const smokeCol = duskAmt > 0.35 ? 0x8e95a6 : 0xe4ddd2;
    for (let i = 0; i < camps.length; i++) {
      const camp = camps[i];
      // Tall gently curling campfire smoke column scaling with active assistants.
      if (camp.active > 0) {
        const puffs = Math.min(5, 2 + Math.floor(camp.active / 2));
        for (let k = 0; k < puffs; k++) {
          const f = (t * 0.18 + k / puffs + i * 0.19) % 1;
          const env = sin(f * PI);
          const driftX = f * 1.65 + 0.32 * sin(t * 0.9 + k * 2.1 + i);
          const driftZ = -f * 0.7 + 0.24 * cos(t * 0.75 + k * 1.7 + i);
          const r = (0.24 + f * 0.42) * env;
          ellip(camp.x + driftX, 2.2 + f * 5.2, camp.z + driftZ, r, r * 0.85, r, smokeCol);
        }
      }
      // Subtle warm rose-coral bush signal lantern rising above any camp waiting on approval or feedback.
      if (camp.attention > 0) {
        const pulse = 0.86 + 0.18 * sin(t * 2.6 + i * 1.3);
        const bob = 0.24 * sin(t * 1.9 + i);
        ellip(camp.x, 4.1 + bob, camp.z, 0.36 * pulse, 0.44 * pulse, 0.36 * pulse, 0xf59d78);
        for (let j = 0; j < 4; j++) {
          const f = (t * 0.36 + j * 0.25 + i * 0.11) % 1;
          const env = sin(f * PI);
          const a = t * 1.3 + j * 1.57 + i;
          ellip(
            camp.x + cos(a) * (0.52 + f * 0.65),
            2.6 + f * 3.2,
            camp.z + sin(a) * (0.52 + f * 0.65),
            0.12 * env,
            0.14 * env,
            0.12 * env,
            j % 2 ? 0xffe272 : 0xf59d78,
          );
        }
      }
    }
  }

  // 2. Two graceful wheeling flocks of Australian Sulphur-Crested Cockatoos gliding high above the Outback valley!
  const birdBody = duskAmt > 0.55 ? 0xd2dce8 : duskAmt > 0.25 ? 0xffe4c4 : 0xfaf7f0;
  const birdCrest = 0xf4dc78;
  const flocks = [
    { cx: -12, cz: -8, rx: 38, rz: 26, alt: 11.5, spd: 0.14, count: 5 },
    { cx: 28, cz: 14, rx: 32, rz: 24, alt: 13.2, spd: -0.115, count: 4 },
  ];
  for (let fi = 0; fi < flocks.length; fi++) {
    const fl = flocks[fi];
    for (let bi = 0; bi < fl.count; bi++) {
      const phase = t * fl.spd + fi * 2.4 - bi * 0.14;
      const spread = (bi - (fl.count - 1) / 2) * 1.65;
      const bx = fl.cx + cos(phase) * (fl.rx + spread);
      const bz = fl.cz + sin(phase) * (fl.rz + spread * 0.7);
      const by = fl.alt + sin(t * 0.7 + bi * 1.3 + fi) * 0.9;
      // Tangent heading angle along the elliptical glide path.
      const vx = -sin(phase) * fl.rx * fl.spd;
      const vz = cos(phase) * fl.rz * fl.spd;
      const heading = Math.atan2(vz, vx);
      const ch = cos(heading),
        sh = sin(heading);
      // Crisp flap cadence with relaxed thermal glide pauses.
      const flapCycle = sin(t * 6.4 + bi * 1.7 + fi * 3.1);
      const glideMix = 0.5 + 0.5 * sin(t * 0.55 + bi * 0.9);
      const wingTilt = flapCycle * (0.18 + 0.36 * glideMix);
      const sc = overview ? 1.15 : 0.85;
      // Torso + tiny golden crest.
      ellip(bx, by, bz, 0.34 * sc, 0.13 * sc, 0.14 * sc, birdBody, heading, 0);
      ellip(
        bx + ch * 0.24 * sc,
        by + 0.11 * sc,
        bz + sh * 0.24 * sc,
        0.1 * sc,
        0.08 * sc,
        0.07 * sc,
        birdCrest,
        heading,
        0,
      );
      // Left & right sweeping wings flapping smoothly.
      const wx = -sh * 0.42 * sc;
      const wz = ch * 0.42 * sc;
      const wy = wingTilt * 0.38 * sc;
      ellip(bx + wx, by + wy, bz + wz, 0.18 * sc, 0.055 * sc, 0.44 * sc, birdBody, heading, wingTilt);
      ellip(bx - wx, by + wy, bz - wz, 0.18 * sc, 0.055 * sc, 0.44 * sc, birdBody, heading, -wingTilt);
    }
  }

  return new Float32Array(out);
}
