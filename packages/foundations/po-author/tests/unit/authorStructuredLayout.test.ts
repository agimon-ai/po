import { describe, expect, it } from 'vitest';

import {
  authorColumnName,
  authorSlideNumber,
  authorStructuredCell,
  authorStructuredTables,
} from '../../src/extensions/workspaces/sessions/(frontend)/_lib/authorStructuredLayout';

const fragment = (id: string, location: string) => ({ id, text: id, location, kind: 'text-run' as const });

describe('authorStructuredLayout', () => {
  it('names columns and cells the way a spreadsheet does', () => {
    expect([1, 26, 27, 52, 703].map(authorColumnName)).toEqual(['A', 'Z', 'AA', 'AZ', 'AAA']);
    expect(authorStructuredCell('csv', 'row 2, column 3')).toEqual({ table: '', row: 2, column: 3, label: 'C2' });
    expect(authorStructuredCell('xlsx', 'xl/worksheets/sheet1.xml!AB12')).toEqual({
      table: 'sheet1',
      row: 12,
      column: 28,
      label: 'AB12',
    });
    expect(authorStructuredCell('csv', 'header')).toBeUndefined();
  });

  it('reads slide numbers from PPTX parts and Markdown slides', () => {
    expect(authorSlideNumber('ppt/slides/slide3.xml')).toBe(3);
    expect(authorSlideNumber('slide 2')).toBe(2);
    expect(authorSlideNumber('ppt/notes.xml')).toBeUndefined();
  });

  it('lays cells into sorted, gap-filled rows per sheet and keeps stray fragments', () => {
    const { tables, loose } = authorStructuredTables('xlsx', [
      fragment('b2', 'xl/worksheets/sheet1.xml!B2'),
      fragment('a1', 'xl/worksheets/sheet1.xml!A1'),
      fragment('other', 'xl/worksheets/sheet2.xml!A1'),
      fragment('stray', 'xl/sharedStrings.xml'),
    ]);
    expect(tables.map((table) => [table.name, table.columns])).toEqual([
      ['sheet1', ['A', 'B']],
      ['sheet2', ['A']],
    ]);
    expect(tables[0]!.rows.map((row) => [row.row, row.cells.map((cell) => cell?.id)])).toEqual([
      [1, ['a1', undefined]],
      [2, [undefined, 'b2']],
    ]);
    expect(loose.map((cell) => cell.id)).toEqual(['stray']);
  });
});
