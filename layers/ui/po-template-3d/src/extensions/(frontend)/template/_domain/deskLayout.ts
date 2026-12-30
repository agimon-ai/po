import type { ActorAnchor } from '../_scene/StudioAnchor';

interface Bounds {
  width: number;
  height: number;
  top: number;
}

/** All measurements are CSS pixels relative to the stage, not the canvas buffer. */
export function deskLayout(bounds: Bounds, actor: ActorAnchor | null, expanded: boolean, play = false) {
  const { width, height, top } = bounds;
  const phone = width < 768;
  const inset = phone ? 0 : 16;
  const available = Math.max(0, height - (height >= 500 ? 80 : 0) - inset);
  const visible =
    actor && actor.x >= 0 && actor.x <= actor.width && actor.y >= top && actor.y <= top + height && actor.size > 0;
  if (play && !expanded) {
    // Mirror Play away from the selected face. Leave room for the camp bar unless the keyboard is up.
    const margin = phone ? 0 : Math.round(width * 0.03);
    const w = phone ? width : Math.min(440, width / 2 - margin);
    const bottom = height < 500 ? 0 : Math.min(160, Math.max(104, height * 0.17));
    const h = Math.min(196, height - bottom);
    const left = !phone && visible && actor.x < width / 2 ? width - margin - w : margin;
    return { box: { left, top: top + height - bottom - h, width: w, height: h }, pointer: null };
  }
  if (expanded || phone || available < 340) {
    const h = expanded || available < 340 ? available : Math.min(available, Math.max(400, height * 0.44));
    const y = top + height - h - inset;
    return {
      box: { left: inset, top: y, width: width - inset * 2, height: h },
      pointer:
        !expanded && visible && actor.y < y ? { left: Math.max(24, Math.min(width - 40, actor.x - 8)), top: -8 } : null,
    };
  }
  const w = Math.min(464, width / 2 - inset);
  const h = Math.min(414, available);
  const right = visible && actor.x < width / 2;
  const gap = visible ? actor.size / 2 + 28 : 0;
  const left = !visible
    ? width - w - inset
    : right
      ? Math.min(width - w - inset, actor.x + gap)
      : Math.max(inset, actor.x - gap - w);
  const y = Math.max(
    top + height - available - inset,
    Math.min(top + height - inset - h, (visible ? actor.y : top + height / 2) - h / 2),
  );
  return {
    box: { left, top: y, width: w, height: h },
    pointer: visible ? { left: right ? -8 : w - 8, top: Math.min(h - 40, Math.max(24, actor.y - y - 8)) } : null,
  };
}
