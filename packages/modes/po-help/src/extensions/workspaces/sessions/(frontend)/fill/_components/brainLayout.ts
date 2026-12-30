import type { BrainLink } from '../../../../../../types/brainGraph';

/** Direct neighbours only, never transitive. */
export function brainNeighborhood(selected: string, links: readonly BrainLink[]): Set<string> {
  const ids = new Set([selected]);
  for (const link of links) {
    if (link.source === selected) ids.add(link.target);
    if (link.target === selected) ids.add(link.source);
  }
  return ids;
}

export interface BrainPoint {
  id: string;
  x: number;
  y: number;
  vx: number;
  vy: number;
}

// ponytail: pairwise forces cover a few hundred nodes; use a quadtree (Barnes-Hut) before raising this.
export const MAX_BRAIN_SIMULATION_NODES = 400;

/** Deterministic golden-angle spiral, so the same graph always starts and settles the same way. */
export function brainSeed(ids: readonly string[]): BrainPoint[] {
  return ids.map((id, index) => {
    const radius = 12 * Math.sqrt(index + 0.5);
    const angle = index * 2.399963229728653;
    return { id, x: Math.cos(angle) * radius, y: Math.sin(angle) * radius, vx: 0, vy: 0 };
  });
}

/** One bounded force step: repulsion between all nodes, springs along links, gravity to the origin. */
export function brainPhysicsStep(
  points: readonly BrainPoint[],
  links: readonly BrainLink[],
  elapsed: number,
): BrainPoint[] {
  if (points.length > MAX_BRAIN_SIMULATION_NODES) throw new Error('Brain simulation node limit exceeded.');
  const step = Math.max(0, Math.min(elapsed, 32)) / (1000 / 60);
  const next = points.map((p) => ({ ...p, vx: p.vx * 0.8 ** step, vy: p.vy * 0.8 ** step }));
  const indices = new Map(points.map((p, i) => [p.id, i]));
  for (let i = 0; i < points.length; i++) {
    for (let j = i + 1; j < points.length; j++) {
      const dx = points[i]!.x - points[j]!.x || (points[i]!.y === points[j]!.y ? 0.5 : 0);
      const dy = points[i]!.y - points[j]!.y;
      const distance = Math.max(1, Math.hypot(dx, dy));
      const force = Math.min(4, 1400 / distance ** 2) * step;
      next[i]!.vx += (dx / distance) * force;
      next[i]!.vy += (dy / distance) * force;
      next[j]!.vx -= (dx / distance) * force;
      next[j]!.vy -= (dy / distance) * force;
    }
  }
  for (const link of links) {
    const a = indices.get(link.source);
    const b = indices.get(link.target);
    if (a === undefined || b === undefined || a === b) continue;
    const dx = points[b]!.x - points[a]!.x;
    const dy = points[b]!.y - points[a]!.y;
    const distance = Math.max(1, Math.hypot(dx, dy));
    const force = (distance - 70) * 0.01 * step;
    next[a]!.vx += (dx / distance) * force;
    next[a]!.vy += (dy / distance) * force;
    next[b]!.vx -= (dx / distance) * force;
    next[b]!.vy -= (dy / distance) * force;
  }
  for (const p of next) {
    p.vx = Math.max(-8, Math.min(8, p.vx - p.x * 0.004 * step));
    p.vy = Math.max(-8, Math.min(8, p.vy - p.y * 0.004 * step));
    p.x += p.vx * step;
    p.y += p.vy * step;
  }
  return next;
}

/** The resting layout, computed up front so a still graph never shows its starting spiral. */
export function brainSettle(points: readonly BrainPoint[], links: readonly BrainLink[], steps = 300): BrainPoint[] {
  let current = [...points];
  for (let i = 0; i < steps; i++) current = brainPhysicsStep(current, links, 1000 / 60);
  return current;
}
