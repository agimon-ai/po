import { describe, expect, it } from 'vitest';

import {
  hashlineSnippet,
  GREP_COLLAPSED_LINES,
  hashlineBody,
  humanizeNotice,
  parseFileHeader,
  parseTaggedLine,
  presentHashlineLines,
  READ_COLLAPSED_LINES,
  resultTextLines,
  takeTrailingNotice,
} from '../../src/exports';

const text = (value: string) => ({ content: [{ type: 'text', text: value }] });

describe('the hashline view', () => {
  it('parses file headers and anchored lines with their markers', () => {
    expect(parseFileHeader('@file src/a.ts#AbCd_-12')).toBe('src/a.ts');
    expect(parseFileHeader('src/a.ts')).toBeUndefined();
    expect(parseTaggedLine('12#abc|const x = 1;')).toEqual({ line: 12, content: 'const x = 1;', marker: undefined });
    expect(parseTaggedLine('>> 3#zzz|hit')).toEqual({ line: 3, content: 'hit', marker: 'match' });
    expect(parseTaggedLine('   4#zzz|near')).toEqual({ line: 4, content: 'near', marker: 'context' });
    expect(parseTaggedLine('0#abc|zero')).toBeUndefined();
    expect(parseTaggedLine('plain')).toBeUndefined();
  });

  it('reads the result text, widening tabs and dropping trailing blanks', () => {
    expect(resultTextLines(text('a\tb\r\nc\n\n'), '')).toEqual(['a  b', 'c']);
    expect(resultTextLines(null, 'from output\n')).toEqual(['from output']);
    expect(resultTextLines({ content: [{ type: 'image', data: 'x' }] }, '')).toEqual(['[Image attached]']);
    expect(resultTextLines({ content: [] }, '')).toEqual([]);
  });

  it('detaches the trailing bracketed notice', () => {
    const readLines = ['1#abc|a', '', '[3 more lines in file. Use offset=2 to continue.]'];
    expect(takeTrailingNotice(readLines)).toBe('[3 more lines in file. Use offset=2 to continue.]');
    expect(readLines).toEqual(['1#abc|a']);
    expect(takeTrailingNotice(['1#abc|a'])).toBeUndefined();

    const grepLines = ['>> 1#abc|a', '', '[Truncated to 5 matches.]'];
    expect(takeTrailingNotice(grepLines)).toBe('[Truncated to 5 matches.]');
    expect(grepLines).toEqual(['>> 1#abc|a']);
  });

  it('groups matches under their file for a grep and drops the header for a read', () => {
    const lines = ['@file a.ts#12345678', '>> 1#abc|x', '   2#abc|y', 'b.ts:3:native'];
    expect(presentHashlineLines(lines, 'grep')).toEqual([
      { type: 'file', path: 'a.ts' },
      { type: 'tagged', value: { line: 1, content: 'x', marker: 'match' } },
      { type: 'tagged', value: { line: 2, content: 'y', marker: 'context' } },
      { type: 'plain', text: 'b.ts:3:native' },
    ]);
    expect(presentHashlineLines(lines, 'read')[0]).toEqual({
      type: 'tagged',
      value: { line: 1, content: 'x', marker: 'match' },
    });
  });

  it('collapses to the budget of each kind, sizing the gutter from what is shown', () => {
    const body = Array.from({ length: 30 }, (_, index) => `${index + 1}#abc|line ${index + 1}`);
    const read = hashlineBody(text(['@file a.ts#12345678', ...body, '', '[note]'].join('\n')), '', 'read', false);
    expect(read.shown).toHaveLength(READ_COLLAPSED_LINES);
    expect(read.hidden).toBe(30 - READ_COLLAPSED_LINES);
    expect(read.notice).toBe('[note]');
    expect(read.gutter).toBe(2);

    const wide = Array.from({ length: 30 }, (_, index) => `>> ${index + 100}#abc|line`);
    const grep = hashlineBody(text(['@file a.ts#12345678', ...wide].join('\n')), '', 'grep', false);
    expect(grep.shown).toHaveLength(GREP_COLLAPSED_LINES);
    expect(grep.hidden).toBe(31 - GREP_COLLAPSED_LINES);
    expect(grep.gutter).toBe(3);

    expect(hashlineBody(text(body.join('\n')), '', 'read', true)).toMatchObject({ hidden: 0, gutter: 2 });
    expect(hashlineBody(null, '', 'grep', false)).toEqual({ shown: [], hidden: 0, notice: undefined, gutter: 1 });
  });

  // Pins the tools' real wording (po-read, po-grep): a person never sees agent instructions or anchor jargon.
  it('rewrites tool notices for a person', () => {
    expect(humanizeNotice('[Showing 40 anchored lines, 50KB limit. Use offset=41 to continue.]')).toBe(
      '[Showing 40 lines, 50KB limit.]',
    );
    expect(
      humanizeNotice(
        '[Lines 3, 9 shown compactly. Their anchors hash the full original lines. 12 more lines in file. Use offset=21 to continue.]',
      ),
    ).toBe('[Lines 3, 9 shown compactly. 12 more lines in file.]');
    expect(humanizeNotice('[src/big.bin: anchors omitted (file over 8 MiB)]')).toBe('[src/big.bin: file over 8 MiB]');
    expect(humanizeNotice('[50KB tagged output limit reached]')).toBe('[50KB output limit reached]');
    expect(humanizeNotice('[Earlier anchors stay valid outside these ranges.]')).toBeUndefined();
    expect(humanizeNotice('[More changed lines omitted. Use read for remaining anchors.]')).toBe(
      '[More changed lines omitted.]',
    );
    expect(humanizeNotice('[Truncated to 5 matches.]')).toBe('[Truncated to 5 matches.]');

    const grep = hashlineBody(
      text(
        [
          '@file a.ts#12345678',
          '>> 1#abc|x',
          'big.bin:2:raw',
          '[big.bin: anchors omitted (file over 8 MiB)]',
          '@file b.ts#12345678',
          '>> 3#abc|y',
          '',
          '[50KB tagged output limit reached]',
        ].join('\n'),
      ),
      '',
      'grep',
      true,
    );
    expect(grep.shown).toContainEqual({ type: 'plain', text: '[big.bin: file over 8 MiB]' });
    expect(grep.notice).toBe('[50KB output limit reached]');
    const rendered = JSON.stringify(grep);
    for (const token of [
      '>> ',
      '#abc|',
      '#12345678',
      'Use offset=',
      'anchored lines',
      'anchors omitted',
      'tagged output',
    ])
      expect(rendered).not.toContain(token);
  });
  it('presents a quoted hashline snippet without its hashes', () => {
    const snippet = hashlineSnippet(
      [
        'Edited src/a.ts (2 ranges).',
        '@file src/a.ts#NEWTAG8',
        '[lines 4-7, was 4-5]',
        '4#abc|context line before',
        '5#def|const x = 2;',
        '6#ghi|const y = 3;',
        '7#jkl|context line after',
        '[lines 20-21, was 18-20]',
        '20#mno|context before deletion',
        '21#pqr|context after deletion',
        '[Earlier anchors stay valid outside these ranges.]',
      ].join('\n'),
    );
    expect(snippet?.gutter).toBe(2);
    expect(snippet?.shown[0]).toEqual({ type: 'plain', text: 'Edited src/a.ts (2 ranges).' });
    expect(snippet?.shown[1]).toEqual({ type: 'file', path: 'src/a.ts' });
    expect(snippet?.shown[2]).toEqual({ type: 'plain', text: '[lines 4-7, was 4-5]' });
    const tagged = snippet?.shown.flatMap((line) => (line.type === 'tagged' ? [line.value.line] : []));
    expect(tagged).toEqual([4, 5, 6, 7, 20, 21]);
    expect(snippet?.shown.at(-1)).toEqual({
      type: 'plain',
      text: '[Earlier anchors stay valid outside these ranges.]',
    });
    expect(snippet?.copyText).toContain('context line before\nconst x = 2;');
    expect(snippet?.copyText).not.toMatch(/#[a-z]{3}\||NEWTAG8/u);

    expect(hashlineSnippet('>> 12#abc|const x = 1;')).toEqual({
      shown: [{ type: 'tagged', value: { line: 12, content: 'const x = 1;', marker: 'match' } }],
      gutter: 2,
      copyText: 'const x = 1;',
    });
    expect(hashlineSnippet('const a = b#abc|c;\nplain prose')).toBeUndefined();
    expect(parseFileHeader('@file src/a.ts#NEWTAG8')).toBeUndefined();
  });
});
