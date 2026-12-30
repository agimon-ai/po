/** A zero-based block of cells. */
export interface SpreadsheetRange {
  row: number;
  column: number;
  rows: number;
  columns: number;
}

export const columnName = (index: number): string =>
  (index >= 26 ? columnName(Math.floor(index / 26) - 1) : '') + String.fromCodePoint(65 + (index % 26));

export const cellName = (row: number, column: number): string => `${columnName(column)}${row + 1}`;

/** `B5`, or `B5:D6` for a block. */
export function rangeName({ row, column, rows, columns }: SpreadsheetRange): string {
  const start = cellName(row, column);
  return rows === 1 && columns === 1 ? start : `${start}:${cellName(row + rows - 1, column + columns - 1)}`;
}

function parseCell(reference: string): { row: number; column: number } | undefined {
  const match = /^([A-Z]{1,3})([1-9]\d{0,6})$/.exec(reference);
  if (match === null) return undefined;
  let column = 0;
  for (const letter of match[1]!) column = column * 26 + letter.charCodeAt(0) - 64;
  return { row: Number(match[2]) - 1, column: column - 1 };
}

/** The block an A1 reference names, in either corner order; undefined when it is not one. */
export function parseRange(reference: string): SpreadsheetRange | undefined {
  const [first, second = first] = reference.toUpperCase().split(':');
  const a = parseCell(first ?? '');
  const b = parseCell(second ?? '');
  if (a === undefined || b === undefined) return undefined;
  return {
    row: Math.min(a.row, b.row),
    column: Math.min(a.column, b.column),
    rows: Math.abs(a.row - b.row) + 1,
    columns: Math.abs(a.column - b.column) + 1,
  };
}

/** The block between two cells a drag started and ended on. */
export function spanning(a: { row: number; column: number }, b: { row: number; column: number }): SpreadsheetRange {
  return {
    row: Math.min(a.row, b.row),
    column: Math.min(a.column, b.column),
    rows: Math.abs(a.row - b.row) + 1,
    columns: Math.abs(a.column - b.column) + 1,
  };
}

/** The corner of `selection` opposite `origin`, the cell a keyboard extension moves. */
export function farCorner(origin: { row: number; column: number }, selection: SpreadsheetRange) {
  return {
    row: origin.row === selection.row ? selection.row + selection.rows - 1 : selection.row,
    column: origin.column === selection.column ? selection.column + selection.columns - 1 : selection.column,
  };
}

/** Tab-separated text of a block, rows on lines, as other spreadsheets copy it. */
export function blockText(
  rows: readonly (readonly ({ text: string } | null | undefined)[])[],
  { row, column, rows: height, columns }: SpreadsheetRange,
): string {
  return rows
    .slice(row, row + height)
    .map((cells) => Array.from({ length: columns }, (_, index) => cells[column + index]?.text ?? '').join('\t'))
    .join('\n');
}

/** Cells that pasting tab-separated `text` at `at` sets, left to right then down. */
export function pastedCells(text: string, at: { row: number; column: number }): { cell: string; input: string }[] {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  if (lines.at(-1) === '') lines.pop();
  return lines.flatMap((line, row) =>
    line.split('\t').map((input, column) => ({ cell: cellName(at.row + row, at.column + column), input })),
  );
}
