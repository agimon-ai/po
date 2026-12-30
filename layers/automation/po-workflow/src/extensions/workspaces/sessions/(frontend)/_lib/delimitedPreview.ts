export const DELIMITED_ROW_STEP = 20;
export const DELIMITED_COLUMN_STEP = 8;

/** Index record boundaries and widths without allocating hidden cell strings. */
export function indexDelimited(text: string, delimiter: ',' | '\t') {
  const rowStarts: number[] = text.length === 0 ? [] : [0];
  let columns = text.length === 0 ? 0 : 1;
  let width = columns;
  let quoted = false;
  let atCellStart = true;
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];
    if (quoted) {
      if (character === '"' && text[index + 1] === '"') index += 1;
      else if (character === '"') quoted = false;
    } else if (character === '"' && atCellStart) {
      quoted = true;
      atCellStart = false;
    } else if (character === delimiter) {
      width += 1;
      atCellStart = true;
    } else if (character === '\n' || character === '\r') {
      columns = Math.max(columns, width);
      width = 1;
      atCellStart = true;
      if (character === '\r' && text[index + 1] === '\n') index += 1;
      if (index + 1 < text.length) rowStarts.push(index + 1);
    } else atCellStart = false;
  }
  return { rowStarts, columns: Math.max(columns, width) };
}

/** Decode only requested records and columns. Every source record remains indexed. */
export function readDelimitedWindow(
  text: string,
  delimiter: ',' | '\t',
  document: ReturnType<typeof indexDelimited>,
  rowLimit: number,
  columnLimit: number,
): string[][] {
  return document.rowStarts.slice(0, rowLimit).map((start) => {
    const cells: string[] = [];
    let cell = '';
    let quoted = false;
    let atCellStart = true;
    for (let index = start; index < text.length; index += 1) {
      const character = text[index];
      if (quoted) {
        if (character === '"' && text[index + 1] === '"') {
          cell += '"';
          index += 1;
        } else if (character === '"') quoted = false;
        else cell += character;
      } else if (character === '"' && atCellStart) {
        quoted = true;
        atCellStart = false;
      } else if (character === delimiter) {
        cells.push(cell);
        if (cells.length === columnLimit) return cells;
        cell = '';
        atCellStart = true;
      } else if (character === '\n' || character === '\r') {
        break;
      } else {
        cell += character;
        atCellStart = false;
      }
    }
    if (cells.length < columnLimit) cells.push(cell);
    return cells;
  });
}
