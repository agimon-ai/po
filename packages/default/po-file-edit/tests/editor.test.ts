import { describe, expect, it } from 'vitest';

import { expandEditorTemplate, splitCommandLine } from '../src/services/commandLine';
describe('editor command utilities', () => {
  it('expands file and line placeholders without a shell', () => {
    expect(expandEditorTemplate('nvim +{line} "{file}"', '/tmp/a file.ts', 12)).toEqual([
      'nvim',
      '+12',
      '/tmp/a file.ts',
    ]);
  });

  it('parses trusted quoting and escaping and appends a missing file token', () => {
    expect(splitCommandLine(`code --goto 'a b' "c d" one\\ two`)).toEqual(['code', '--goto', 'a b', 'c d', 'one two']);
    expect(expandEditorTemplate('vi +{line}', '/tmp/a.ts', 7)).toEqual(['vi', '+7', '/tmp/a.ts']);
    expect(splitCommandLine('vi trailing\\')).toEqual(['vi', 'trailing\\']);
  });

  it('rejects empty commands and unterminated quotes', () => {
    expect(() => splitCommandLine('   ')).toThrow('must not be empty');
    expect(() => splitCommandLine("vi 'broken")).toThrow('unterminated quote');
    expect(() => splitCommandLine('vi "broken')).toThrow('unterminated quote');
  });
});
