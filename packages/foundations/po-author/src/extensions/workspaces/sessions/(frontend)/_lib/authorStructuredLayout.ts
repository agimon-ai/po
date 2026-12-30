import type { AuthorDocumentKind } from '../../../../../types/authorKind';
import type { DocumentFragment } from '../../../../../types/structuredDocuments';

/** One table of cells: a CSV file or one XLSX worksheet. `rows[i].cells[j]` is empty where the file has no cell. */
export type AuthorStructuredTable = {
  name: string;
  columns: string[];
  rows: { row: number; cells: (DocumentFragment | undefined)[] }[];
};

/** Spreadsheet column letters for a 1-based index: 1 is A, 27 is AA. */
export function authorColumnName(index: number): string {
  let name = '';
  for (let rest = index; rest > 0; rest = Math.floor((rest - 1) / 26)) {
    name = String.fromCharCode(65 + ((rest - 1) % 26)) + name;
  }
  return name;
}

function columnIndex(letters: string): number {
  return letters.split('').reduce((total, letter) => total * 26 + letter.charCodeAt(0) - 64, 0);
}

/** Where a CSV or XLSX fragment sits: `row 2, column 3` or `xl/worksheets/sheet1.xml!C2`. */
export function authorStructuredCell(
  kind: AuthorDocumentKind,
  location: string,
): { table: string; row: number; column: number; label: string } | undefined {
  if (kind === 'csv') {
    const match = location.match(/^row\s*(\d+),\s*column\s*(\d+)$/u);
    if (!match) return undefined;
    const row = Number(match[1]);
    const column = Number(match[2]);
    return { table: '', row, column, label: `${authorColumnName(column)}${row}` };
  }
  const match = location.match(/^(?:.*\/)?([^/!]+?)(?:\.xml)?!([A-Z]+)(\d+)$/u);
  if (!match) return undefined;
  const row = Number(match[3]);
  return { table: match[1]!, row, column: columnIndex(match[2]!), label: `${match[2]}${row}` };
}

/** The 1-based slide a PPTX or Markdown slides fragment belongs to. */
export function authorSlideNumber(location: string): number | undefined {
  const slide = Number(location.match(/(?:slide\s*|slides\/slide)(\d+)/u)?.[1]);
  return Number.isSafeInteger(slide) ? slide : undefined;
}

/** Cell fragments as tables in file order, plus any fragment whose location is not a cell. */
export function authorStructuredTables(
  kind: AuthorDocumentKind,
  fragments: readonly DocumentFragment[],
): { tables: AuthorStructuredTable[]; loose: DocumentFragment[] } {
  // A fragment without a cell location, or a second fragment for a filled cell, is listed after the tables.
  const grids = new Map<string, Map<number, Map<number, DocumentFragment>>>();
  const loose: DocumentFragment[] = [];
  for (const fragment of fragments) {
    const cell = authorStructuredCell(kind, fragment.location);
    if (!cell) {
      loose.push(fragment);
      continue;
    }
    const grid = grids.get(cell.table) ?? new Map<number, Map<number, DocumentFragment>>();
    const row = grid.get(cell.row) ?? new Map<number, DocumentFragment>();
    if (row.has(cell.column)) {
      loose.push(fragment);
      continue;
    }
    row.set(cell.column, fragment);
    grid.set(cell.row, row);
    grids.set(cell.table, grid);
  }
  const tables = [...grids].map(([name, grid]) => {
    const width = Math.max(...[...grid.values()].flatMap((row) => [...row.keys()]));
    const columns = Array.from({ length: width }, (_, index) => index + 1);
    return {
      name,
      columns: columns.map(authorColumnName),
      rows: [...grid]
        .sort(([a], [b]) => a - b)
        .map(([row, cells]) => ({ row, cells: columns.map((column) => cells.get(column)) })),
    };
  });
  return { tables, loose };
}
