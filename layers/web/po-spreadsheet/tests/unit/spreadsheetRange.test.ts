import { expect, it } from 'vitest';

import {
  blockText,
  cellName,
  farCorner,
  parseRange,
  pastedCells,
  rangeName,
  spanning,
} from '../../src/extensions/workspaces/sessions/(frontend)/fill/_lib/spreadsheetRange';

it('round-trips A1 references, including past column Z and reversed corners', () => {
  expect(cellName(0, 0)).toBe('A1');
  expect(cellName(9, 26)).toBe('AA10');
  expect(cellName(0, 701)).toBe('ZZ1');
  expect(parseRange('B5:D6')).toEqual({ row: 4, column: 1, rows: 2, columns: 3 });
  expect(parseRange('d6:b5')).toEqual({ row: 4, column: 1, rows: 2, columns: 3 });
  expect(rangeName(parseRange('AA10')!)).toBe('AA10');
  expect(rangeName(spanning({ row: 6, column: 3 }, { row: 4, column: 1 }))).toBe('B5:D7');
  for (const bad of ['', 'A0', '5B', 'B5:', 'B5:C0']) expect(parseRange(bad)).toBeUndefined();
});

it('copies a block as tab-separated text and pastes it back cell by cell', () => {
  const rows = [
    [{ text: 'a' }, null, { text: 'c' }],
    [{ text: 'd' }, { text: 'e' }],
  ];
  const block = { row: 0, column: 0, rows: 2, columns: 3 };
  expect(blockText(rows, block)).toBe('a\t\tc\nd\te\t');
  expect(pastedCells('1\t=A1*2\r\n3\t4\n', { row: 4, column: 1 })).toEqual([
    { cell: 'B5', input: '1' },
    { cell: 'C5', input: '=A1*2' },
    { cell: 'B6', input: '3' },
    { cell: 'C6', input: '4' },
  ]);
});

it('extends a selection from the corner opposite where it started', () => {
  const block = { row: 2, column: 1, rows: 3, columns: 2 };
  expect(farCorner({ row: 2, column: 1 }, block)).toEqual({ row: 4, column: 2 });
  expect(farCorner({ row: 4, column: 2 }, block)).toEqual({ row: 2, column: 1 });
});
