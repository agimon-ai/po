export { homeAppEntries, homePageRoute } from '@agimon-ai/po-web-dashboard/core';

export type HomeTileSize = 'small' | 'wide' | 'tall' | 'large';

/** Phone widths use a natural-height stack; wider content can use the tile grid. */
export function homeTileColumns(width: number): number {
  return width >= 960 ? 4 : width >= 600 ? 2 : 1;
}

/** Row-major placement never backfills before the previous tile, keeping reading order intact. */
export function placeTiles(sizes: readonly HomeTileSize[], columns: number) {
  if (!Number.isInteger(columns) || columns < 1) throw new Error('Tile columns must be a positive integer.');
  const occupied = new Set<number>();
  let cursor = 0;
  return sizes.map((size) => {
    const columnSpan = Math.min(size === 'wide' || size === 'large' ? 2 : 1, columns);
    const rowSpan = size === 'tall' || size === 'large' ? 2 : 1;
    const fits = (cell: number) => {
      if ((cell % columns) + columnSpan > columns) return false;
      for (let row = 0; row < rowSpan; row++)
        for (let column = 0; column < columnSpan; column++)
          if (occupied.has(cell + row * columns + column)) return false;
      return true;
    };
    while (!fits(cursor)) cursor++;
    const start = cursor;
    for (let row = 0; row < rowSpan; row++)
      for (let column = 0; column < columnSpan; column++) occupied.add(start + row * columns + column);
    cursor++;
    return { column: start % columns, row: Math.floor(start / columns), columnSpan, rowSpan };
  });
}
