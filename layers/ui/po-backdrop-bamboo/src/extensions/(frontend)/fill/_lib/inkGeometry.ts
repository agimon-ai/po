/**
 * The approved ink painting, cut into transparent corner layers: the bamboo and Po on the right, the mountain
 * and sun or moon top left, the banks and stream bottom left. The top cuts run through empty silk; the two
 * bottom pieces share one ground band, so they overlap by `blend` either side of `x2` and crossfade there.
 * The silk itself is the theme's own surface plus a neutral grain, so any theme shows through.
 */
export const INK_ART = { width: 1585, height: 992, cut: { x1: 716, y: 528, x2: 772, blend: 56 } } as const;

/** Painting pixels as a share of the backdrop's height, in container units. */
const cqh = (pixels: number): string => `${((pixels / INK_ART.height) * 100).toFixed(3)}cqh`;
const percent = (pixels: number): string => `${((pixels / INK_ART.height) * 100).toFixed(3)}%`;

/**
 * Every layer scales with the backdrop's height, so at the painting's own 16:10 the three reassemble into
 * it exactly. Wider, empty silk opens between them; narrower, the left layers shrink until they meet the
 * right one's paint, and vanish on a portrait screen, leaving the bamboo and Po.
 */
export function inkLayout() {
  const { width, height, cut } = INK_ART;
  return {
    right: { aspectRatio: `${width - cut.x1} / ${height}` },
    topLeft: { height: percent(cut.y), maxWidth: `calc(100% - ${cqh(width - cut.x1)})` },
    bottomLeft: { height: percent(height - cut.y), maxWidth: `calc(100% - ${cqh(width - cut.x2 - cut.blend)})` },
  };
}
