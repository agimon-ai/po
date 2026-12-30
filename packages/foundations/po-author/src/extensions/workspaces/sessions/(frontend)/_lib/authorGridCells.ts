export const AUTHOR_GRID_COLUMNS = 'ABCDEFGH' as const;
export const AUTHOR_GRID_SIZE = 8;

export function parseAuthorGridCell(cell: string): { cell: string; column: number; row: number } {
  const normalized = cell.trim().toUpperCase();
  if (!/^[A-H][1-8]$/u.test(normalized)) throw new Error(`Invalid Author grid cell '${cell}'. Expected A1 through H8.`);
  return {
    cell: normalized,
    column: AUTHOR_GRID_COLUMNS.indexOf(normalized[0] as (typeof AUTHOR_GRID_COLUMNS)[number]),
    row: Number(normalized[1]) - 1,
  };
}
