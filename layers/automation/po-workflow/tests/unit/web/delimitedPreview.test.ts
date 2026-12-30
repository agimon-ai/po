import { describe, expect, it } from 'vitest';

import {
  DELIMITED_COLUMN_STEP,
  DELIMITED_ROW_STEP,
  indexDelimited,
  readDelimitedWindow,
} from '../../../src/extensions/workspaces/sessions/(frontend)/_lib/delimitedPreview';

const read = (text: string, delimiter: ',' | '\t' = ',') =>
  readDelimitedWindow(text, delimiter, indexDelimited(text, delimiter), Infinity, Infinity);

describe('delimited preview records', () => {
  it('preserves quoted separators, multiline values, escaped quotes, CRLF and trailing empty cells', () => {
    const text = 'name,"a,b","line\r\nbreak","a""quote",\r\nlast,row,,,';
    expect(read(text)).toEqual([
      ['name', 'a,b', 'line\r\nbreak', 'a"quote', ''],
      ['last', 'row', '', '', ''],
    ]);
    expect(indexDelimited(text, ',')).toMatchObject({ columns: 5 });
  });

  it('uses TSV separators without changing quoted tab or newline content', () => {
    expect(read('first\t"a\tb"\t"x\ny"\nnext\trow', '\t')).toEqual([
      ['first', 'a\tb', 'x\ny'],
      ['next', 'row'],
    ]);
  });

  it('distinguishes empty documents, blank records, trailing newlines and CR-only records', () => {
    expect(read('')).toEqual([]);
    expect(indexDelimited('', ',').columns).toBe(0);
    expect(read('\n')).toEqual([['']]);
    expect(read('a\n\n')).toEqual([['a'], ['']]);
    expect(read('a\r\nb\r\n')).toEqual([['a'], ['b']]);
    expect(read('a\rb\r')).toEqual([['a'], ['b']]);
  });

  it('does not reinterpret a first source record as headers and retains irregular widths', () => {
    const text = 'first,record\nnext\nlast,wide,row';
    expect(read(text)).toEqual([['first', 'record'], ['next'], ['last', 'wide', 'row']]);
    expect(indexDelimited(text, ',').columns).toBe(3);
  });

  it('preserves partial quoted records and literal quotes outside the opening position', () => {
    expect(read('"unfinished\nrecord')).toEqual([['unfinished\nrecord']]);
    expect(read('ab"cd,"",tail')).toEqual([['ab"cd', '', 'tail']]);
  });

  it('indexes all records beyond the old500 cap without decoding hidden cells', () => {
    const text = Array.from({ length: 503 }, (_, row) =>
      Array.from({ length: 17 }, (_, column) => `${row + 1}:${column + 1}`).join(','),
    ).join('\n');
    const document = indexDelimited(text, ',');
    expect(document.rowStarts).toHaveLength(503);
    expect(document.columns).toBe(17);
    const first = readDelimitedWindow(text, ',', document, DELIMITED_ROW_STEP, DELIMITED_COLUMN_STEP);
    expect(first).toHaveLength(20);
    expect(first.every((row) => row.length === 8)).toBe(true);
    expect(first[19]?.[7]).toBe('20:8');
    const expanded = readDelimitedWindow(text, ',', document, 40, 16);
    expect(expanded).toHaveLength(40);
    expect(expanded[39]?.[15]).toBe('40:16');
    expect(readDelimitedWindow(text, ',', document, 520, 24)[502]?.[16]).toBe('503:17');
  });
});
