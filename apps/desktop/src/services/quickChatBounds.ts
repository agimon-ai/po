export interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

const GAP = 4;

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

/**
 * Where the quick chat sits: centred under the menu bar icon, or above it when the icon is in a bottom taskbar,
 * always inside the display's work area and never larger than it.
 */
export function quickChatBounds(icon: Box, workArea: Box, size: { width: number; height: number }): Box {
  const width = Math.min(size.width, workArea.width);
  const height = Math.min(size.height, workArea.height);
  const below = icon.y + icon.height / 2 < workArea.y + workArea.height / 2;
  const x = Math.round(icon.x + icon.width / 2 - width / 2);
  const y = below ? icon.y + icon.height + GAP : icon.y - height - GAP;
  return {
    x: clamp(x, workArea.x, workArea.x + workArea.width - width),
    y: clamp(y, workArea.y, workArea.y + workArea.height - height),
    width,
    height,
  };
}
