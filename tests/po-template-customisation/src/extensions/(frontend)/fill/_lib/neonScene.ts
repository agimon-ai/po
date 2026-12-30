/**
 * A futuristic scene drawn on a 2D canvas in the active theme's colours: a background gradient,
 * cyan, violet and magenta auroras drifting slowly, a particle network linking nearby nodes, and
 * a perspective grid rolling toward the viewer. Dark themes glow; light themes paint soft
 * pastels with no glow, so the scene suits whichever theme the app wears.
 */

export type Rgb = readonly [number, number, number];

export interface NeonPalette {
  dark: boolean;
  bg: Rgb;
  cyan: Rgb;
  violet: Rgb;
  magenta: Rgb;
}

const NODE_COUNT = 70;
/** Nodes closer than this, in CSS pixels, are linked. */
const LINK_DISTANCE = 150;
/** Where the floor grid meets the sky, as a share of the height. */
const HORIZON = 0.66;

/** `#rgb` or `#rrggbb` to channels; anything else gives `fallback`. */
export function parseHex(value: string, fallback: Rgb): Rgb {
  const hex = value.trim().replace(/^#/, '');
  const full = hex.length === 3 ? hex.replace(/./g, '$&$&') : hex.slice(0, 6);
  if (!/^[0-9a-f]{6}$/i.test(full)) return fallback;
  return [0, 2, 4].map((at) => Number.parseInt(full.slice(at, at + 2), 16)) as unknown as Rgb;
}

function rgba([r, g, b]: Rgb, alpha: number): string {
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

/** `a` moved `amount` of the way toward `b`. */
function mix(a: Rgb, b: Rgb, amount: number): Rgb {
  return [0, 1, 2].map((i) => Math.round(a[i]! + (b[i]! - a[i]!) * amount)) as unknown as Rgb;
}

/** The same "random" scatter on every load. */
function seeded(index: number): number {
  const x = Math.sin(index * 12.9898) * 43758.5453;
  return x - Math.floor(x);
}

interface Node {
  x: number;
  y: number;
  vx: number;
  vy: number;
}

export interface NeonScene {
  /** Draws the frame at `seconds`; `dt` moves the network, so pass 0 for a still frame. */
  draw(
    ctx: CanvasRenderingContext2D,
    width: number,
    height: number,
    seconds: number,
    dt: number,
    palette: NeonPalette,
  ): void;
}

export function createNeonScene(): NeonScene {
  // Positions are shares of the canvas, so a resize keeps the network where it was.
  const nodes: Node[] = Array.from({ length: NODE_COUNT }, (_, i) => ({
    x: seeded(i),
    y: seeded(i + 100) * HORIZON,
    vx: (seeded(i + 200) - 0.5) * 0.02,
    vy: (seeded(i + 300) - 0.5) * 0.02,
  }));

  function background(ctx: CanvasRenderingContext2D, w: number, h: number, p: NeonPalette) {
    const sky = ctx.createLinearGradient(0, 0, 0, h);
    if (p.dark) {
      sky.addColorStop(0, rgba(mix(p.bg, [0, 0, 0], 0.45), 1));
      sky.addColorStop(1, rgba(mix(p.bg, p.violet, 0.12), 1));
    } else {
      sky.addColorStop(0, rgba(mix(p.bg, [255, 255, 255], 0.35), 1));
      sky.addColorStop(1, rgba(mix(p.bg, p.violet, 0.1), 1));
    }
    ctx.fillStyle = sky;
    ctx.fillRect(0, 0, w, h);
  }

  function auroras(ctx: CanvasRenderingContext2D, w: number, h: number, t: number, p: NeonPalette) {
    // Light adds up on a dark sky; on a light one it would bleach to white, so paint instead.
    ctx.globalCompositeOperation = p.dark ? 'lighter' : 'source-over';
    const size = Math.max(w, h);
    const strength = p.dark ? 0.38 : 0.42;
    [
      { colour: p.cyan, radius: 0.45, speed: 0.05, phase: 0 },
      { colour: p.violet, radius: 0.5, speed: 0.04, phase: 2.1 },
      { colour: p.magenta, radius: 0.35, speed: 0.06, phase: 4.2 },
    ].forEach((aurora) => {
      const angle = t * aurora.speed + aurora.phase;
      const x = w * (0.5 + Math.cos(angle) * 0.35);
      const y = h * (0.35 + Math.sin(angle * 1.3) * 0.25);
      const glow = ctx.createRadialGradient(x, y, 0, x, y, size * aurora.radius);
      glow.addColorStop(0, rgba(aurora.colour, strength));
      glow.addColorStop(1, rgba(aurora.colour, 0));
      ctx.fillStyle = glow;
      ctx.fillRect(0, 0, w, h);
    });
    ctx.globalCompositeOperation = 'source-over';
  }

  function grid(ctx: CanvasRenderingContext2D, w: number, h: number, t: number, p: NeonPalette) {
    const horizon = h * HORIZON;
    const depth = h - horizon;
    const line = p.dark ? p.cyan : mix(p.cyan, p.violet, 0.4);
    const weight = p.dark ? 1 : 1.15;
    ctx.lineWidth = 1;
    // Lines running away from the viewer, meeting at the centre of the horizon.
    ctx.strokeStyle = rgba(line, 0.22 * weight);
    for (let i = -14; i <= 14; i++) {
      ctx.beginPath();
      ctx.moveTo(w / 2, horizon);
      ctx.lineTo(w / 2 + i * w * 0.09, h);
      ctx.stroke();
    }
    // Cross lines rolling toward the viewer, closer together and fainter near the horizon.
    const roll = (t * 0.25) % 1;
    for (let i = 0; i < 14; i++) {
      const z = (i + roll) / 14;
      const y = horizon + depth * z * z;
      ctx.strokeStyle = rgba(line, (0.05 + z * 0.4) * weight);
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(w, y);
      ctx.stroke();
    }
    // A bright horizon line.
    const glow = ctx.createLinearGradient(0, 0, w, 0);
    glow.addColorStop(0, rgba(line, 0));
    glow.addColorStop(0.5, rgba(line, p.dark ? 0.9 : 0.6));
    glow.addColorStop(1, rgba(line, 0));
    ctx.strokeStyle = glow;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(0, horizon);
    ctx.lineTo(w, horizon);
    ctx.stroke();
  }

  function network(ctx: CanvasRenderingContext2D, w: number, h: number, t: number, dt: number, p: NeonPalette) {
    for (const node of nodes) {
      node.x += node.vx * dt;
      node.y += node.vy * dt;
      if (node.x < 0 || node.x > 1) node.vx *= -1;
      if (node.y < 0 || node.y > HORIZON) node.vy *= -1;
    }
    const linkAlpha = p.dark ? 0.55 : 0.6;
    ctx.lineWidth = 1;
    for (let a = 0; a < nodes.length; a++) {
      for (let b = a + 1; b < nodes.length; b++) {
        const dx = (nodes[a]!.x - nodes[b]!.x) * w;
        const dy = (nodes[a]!.y - nodes[b]!.y) * h;
        const distance = Math.hypot(dx, dy);
        if (distance > LINK_DISTANCE) continue;
        ctx.strokeStyle = rgba(p.violet, (1 - distance / LINK_DISTANCE) * linkAlpha);
        ctx.beginPath();
        ctx.moveTo(nodes[a]!.x * w, nodes[a]!.y * h);
        ctx.lineTo(nodes[b]!.x * w, nodes[b]!.y * h);
        ctx.stroke();
      }
    }
    // Nodes glow on a dark sky and sit as crisp dots on a light one.
    const node = p.dark ? mix(p.cyan, [255, 255, 255], 0.5) : p.cyan;
    if (p.dark) {
      ctx.shadowColor = rgba(node, 1);
      ctx.shadowBlur = 10;
    }
    nodes.forEach((point, i) => {
      ctx.fillStyle = rgba(node, (p.dark ? 0.55 : 0.6) + 0.4 * Math.abs(Math.sin(t * 1.5 + i)));
      ctx.beginPath();
      ctx.arc(point.x * w, point.y * h, p.dark ? 1.8 : 2.6, 0, Math.PI * 2);
      ctx.fill();
    });
    ctx.shadowBlur = 0;
  }

  return {
    draw(ctx, w, h, t, dt, palette) {
      background(ctx, w, h, palette);
      auroras(ctx, w, h, t, palette);
      grid(ctx, w, h, t, palette);
      network(ctx, w, h, t, dt, palette);
    },
  };
}
