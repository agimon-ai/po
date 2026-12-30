import { expect, it } from 'vitest';

import { parseMarkdown } from '../src/lib/markdown';
import { codePrefix, inlineLength, inlinePrefix, readingPrefix } from '../src/lib/reading';

it('bounds code by both characters and lines with no dangling surrogate', () => {
  expect(codePrefix('x'.repeat(2000), 1)).toHaveLength(640);
  const lines = Array.from({ length: 40 }, (_, i) => `line${i}`).join('\n');
  expect(codePrefix(lines, 1).split('\n')).toHaveLength(12);
  expect(codePrefix(lines, 2).split('\n')).toHaveLength(24);
  expect(codePrefix(lines, 4)).toBe(lines);
  expect(readingPrefix('a😀b', 2)).toBe('a');
  expect(readingPrefix('a😀b', 3)).toBe('a😀');
});

it('clips parsed inline labels, not destinations, structure or original source', () => {
  const source = '**hello [world](https://example.com/complete)** ![preview](image.png)';
  const blocks = parseMarkdown(source);
  const paragraph = blocks[0]!;
  if (paragraph.type !== 'paragraph') throw new Error('Expected paragraph');
  const original = JSON.stringify(paragraph.children);
  const prefix = inlinePrefix(paragraph.children, 8);
  expect(prefix).toEqual([
    {
      type: 'strong',
      children: [
        { type: 'text', text: 'hello ' },
        { type: 'link', href: 'https://example.com/complete', children: [{ type: 'text', text: 'wo' }] },
      ],
    },
  ]);
  expect(inlineLength(prefix)).toBe(8);
  expect(JSON.stringify(paragraph.children)).toBe(original);
  expect(inlinePrefix(paragraph.children, 100)).toEqual(paragraph.children);
});

it('uses the real parser for an unclosed streaming code fence', () => {
  const source = '```ts\n' + 'const value = 1;\n'.repeat(40);
  const block = parseMarkdown(source)[0]!;
  expect(block.type).toBe('code');
  if (block.type !== 'code') throw new Error('Expected code');
  expect(codePrefix(block.text, 1).split('\n')).toHaveLength(12);
  expect(parseMarkdown(source + '```')[0]).toEqual({ ...block, text: block.text.trimEnd() });
});
