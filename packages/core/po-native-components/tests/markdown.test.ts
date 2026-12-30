import { describe, expect, it } from 'vitest';

import { exactReference, parseInline, parseMarkdown, splitWebLinks } from '../src/lib/markdown';

const link = (text: string, href = text) => ({ type: 'link', href, children: [{ type: 'text', text }] });

describe('parseMarkdown blocks', () => {
  it('reads ATX headings at every level and ignores a closing hash run', () => {
    expect(parseMarkdown('# One\n### Three ###\n###### Six')).toEqual([
      { type: 'heading', level: 1, children: [{ type: 'text', text: 'One' }] },
      { type: 'heading', level: 3, children: [{ type: 'text', text: 'Three' }] },
      { type: 'heading', level: 6, children: [{ type: 'text', text: 'Six' }] },
    ]);
  });

  it('keeps a hash with no space as paragraph text', () => {
    expect(parseMarkdown('#hashtag')).toEqual([{ type: 'paragraph', children: [{ type: 'text', text: '#hashtag' }] }]);
  });

  it('reads a bullet list', () => {
    expect(parseMarkdown('- one\n* two\n+ three')).toEqual([
      {
        type: 'list',
        ordered: false,
        start: 1,
        items: [[{ type: 'text', text: 'one' }], [{ type: 'text', text: 'two' }], [{ type: 'text', text: 'three' }]],
      },
    ]);
  });

  it('reads a numbered list with its start number and a continuation line', () => {
    expect(parseMarkdown('3. first\n   still first\n4) second')).toEqual([
      {
        type: 'list',
        ordered: true,
        start: 3,
        items: [[{ type: 'text', text: 'first still first' }], [{ type: 'text', text: 'second' }]],
      },
    ]);
  });

  it('splits a bullet list from a following numbered list', () => {
    const blocks = parseMarkdown('- a\n1. b');
    expect(blocks.map((block) => block.type === 'list' && block.ordered)).toEqual([false, true]);
  });

  it('reads a fence with a language', () => {
    expect(parseMarkdown('```ts\nconst a = 1;\n\nconst b = 2;\n```')).toEqual([
      { type: 'code', language: 'ts', text: 'const a = 1;\n\nconst b = 2;' },
    ]);
  });

  it('reads a fence without a language, and a tilde fence', () => {
    expect(parseMarkdown('```\nplain\n```\n~~~~\ntilde\n~~~~')).toEqual([
      { type: 'code', language: undefined, text: 'plain' },
      { type: 'code', language: undefined, text: 'tilde' },
    ]);
  });

  it('runs an unclosed fence to the end of the text', () => {
    expect(parseMarkdown('before\n```py\nprint(1)\nprint(2)')).toEqual([
      { type: 'paragraph', children: [{ type: 'text', text: 'before' }] },
      { type: 'code', language: 'py', text: 'print(1)\nprint(2)' },
    ]);
  });

  it('does not close a fence on a shorter run', () => {
    expect(parseMarkdown('````\n```\n````')).toEqual([{ type: 'code', language: undefined, text: '```' }]);
  });

  it('joins paragraph lines with a space and splits paragraphs on a blank line', () => {
    expect(parseMarkdown('one\ntwo\n\nthree')).toEqual([
      { type: 'paragraph', children: [{ type: 'text', text: 'one two' }] },
      { type: 'paragraph', children: [{ type: 'text', text: 'three' }] },
    ]);
  });

  it('keeps a line break after two trailing spaces or a backslash', () => {
    expect(parseMarkdown('one  \ntwo\\\nthree')).toEqual([
      { type: 'paragraph', children: [{ type: 'text', text: 'one\ntwo\nthree' }] },
    ]);
  });

  it('reads a blockquote as blocks of its own', () => {
    expect(parseMarkdown('> It begins with one\n> server.\n>\n> - a list\n\nafter')).toEqual([
      {
        type: 'quote',
        children: [
          { type: 'paragraph', children: [{ type: 'text', text: 'It begins with one server.' }] },
          { type: 'list', ordered: false, start: 1, items: [[{ type: 'text', text: 'a list' }]] },
        ],
      },
      { type: 'paragraph', children: [{ type: 'text', text: 'after' }] },
    ]);
  });

  it('reads a GFM table, padding short rows and keeping escaped pipes', () => {
    expect(parseMarkdown('| WordPress | Po |\n| --- | :-: |\n| core | `a\\|b` |\n| themes\n\nnext')).toEqual([
      {
        type: 'table',
        header: [[{ type: 'text', text: 'WordPress' }], [{ type: 'text', text: 'Po' }]],
        rows: [
          [[{ type: 'text', text: 'core' }], [{ type: 'code', text: 'a|b' }]],
          [[{ type: 'text', text: 'themes' }], []],
        ],
      },
      { type: 'paragraph', children: [{ type: 'text', text: 'next' }] },
    ]);
  });

  it('leaves a pipe line with no divider as paragraph text', () => {
    expect(parseMarkdown('a | b\nc')).toEqual([{ type: 'paragraph', children: [{ type: 'text', text: 'a | b c' }] }]);
  });

  it('drops HTML blocks and comments but keeps inline tags inside a paragraph', () => {
    const source = [
      '<p align="center">',
      '  <picture>',
      '    <img alt="Po" src="logo.png" width="440">',
      '  </picture>',
      '</p>',
      '',
      '# Po',
      '',
      '<!-- a note',
      'over two lines -->',
      'Press <kbd>Enter</kbd> to send.',
    ].join('\n');
    expect(parseMarkdown(source)).toEqual([
      { type: 'heading', level: 1, children: [{ type: 'text', text: 'Po' }] },
      { type: 'paragraph', children: [{ type: 'text', text: 'Press <kbd>Enter</kbd> to send.' }] },
    ]);
  });

  it('reads a thematic break', () => {
    expect(parseMarkdown('a\n\n---\n\nb').map((block) => block.type)).toEqual(['paragraph', 'rule', 'paragraph']);
  });

  it('keeps excessive blockquote nesting literal without losing source', () => {
    const source = `${'> '.repeat(1_000)}leaf\r\n\r\nafter`;
    expect(parseMarkdown(source)).toEqual([{ type: 'paragraph', children: [{ type: 'text', text: source }] }]);
  });

  it('shares a work budget across separate paragraphs', () => {
    const source = `${'['.repeat(600)}\n\n`.repeat(100);
    expect(parseMarkdown(source)).toEqual([{ type: 'paragraph', children: [{ type: 'text', text: source }] }]);
  });

  it('keeps oversized input literal', () => {
    const source = '**bold**\r\n'.repeat(12_000);
    expect(parseMarkdown(source)).toEqual([{ type: 'paragraph', children: [{ type: 'text', text: source }] }]);
    expect(parseInline(source)).toEqual([{ type: 'text', text: source }]);
  });

  it('treats CRLF and CR line endings as LF', () => {
    expect(parseMarkdown('# Title\r\n\r\n- a\r\n- b\r```\rx\r```')).toEqual([
      { type: 'heading', level: 1, children: [{ type: 'text', text: 'Title' }] },
      { type: 'list', ordered: false, start: 1, items: [[{ type: 'text', text: 'a' }], [{ type: 'text', text: 'b' }]] },
      { type: 'code', language: undefined, text: 'x' },
    ]);
  });
});

describe('parseInline', () => {
  it('reads inline code and keeps markup inside it literal', () => {
    expect(parseInline('run `pnpm **test**` now')).toEqual([
      { type: 'text', text: 'run ' },
      { type: 'code', text: 'pnpm **test**' },
      { type: 'text', text: ' now' },
    ]);
  });

  it('reads a double-backtick span holding a backtick', () => {
    expect(parseInline('`` a`b ``')).toEqual([{ type: 'code', text: 'a`b' }]);
  });

  it('leaves an unmatched backtick as text', () => {
    expect(parseInline('a ` b')).toEqual([{ type: 'text', text: 'a ` b' }]);
  });

  it('reads an @scheme:value reference as a po-reference link, shedding sentence punctuation', () => {
    expect(parseInline('ask @session:release-notes, then `@session:x` or a@b:c')).toEqual([
      { type: 'text', text: 'ask ' },
      {
        type: 'link',
        href: 'po-reference:session%3Arelease-notes',
        children: [{ type: 'text', text: '@session:release-notes' }],
      },
      { type: 'text', text: ', then ' },
      { type: 'code', text: '@session:x' },
      { type: 'text', text: ' or a@b:c' },
    ]);
  });

  it('links bare http(s) URLs, shedding sentence punctuation and unmatched brackets', () => {
    expect(parseInline('see https://example.com/a_b*c, or (http://localhost:3000/x).')).toEqual([
      { type: 'text', text: 'see ' },
      link('https://example.com/a_b*c'),
      { type: 'text', text: ', or (' },
      link('http://localhost:3000/x'),
      { type: 'text', text: ').' },
    ]);
    expect(parseInline('https://en.wikipedia.org/wiki/Po_(film)!')).toEqual([
      link('https://en.wikipedia.org/wiki/Po_(film)'),
      { type: 'text', text: '!' },
    ]);
    expect(parseInline('HTTPS://Example.com')).toEqual([link('HTTPS://Example.com', 'https://example.com/')]);
  });

  it('links <url> autolinks', () => {
    expect(parseInline('go <https://example.com/x> now')).toEqual([
      { type: 'text', text: 'go ' },
      link('https://example.com/x'),
      { type: 'text', text: ' now' },
    ]);
  });

  it('leaves URLs in code, link labels, words, credentials and hostless text alone', () => {
    expect(parseInline('`https://a.com`')).toEqual([{ type: 'code', text: 'https://a.com' }]);
    expect(parseMarkdown('```\nhttps://a.com\n```')).toEqual([
      { type: 'code', language: undefined, text: 'https://a.com' },
    ]);
    expect(parseInline('[https://a.com](https://b.com)')).toEqual([
      { type: 'link', href: 'https://b.com', children: [{ type: 'text', text: 'https://a.com' }] },
    ]);
    for (const text of ['foohttps://a.com', 'https://', 'https://user:pw@a.com'])
      expect(parseInline(text)).toEqual([{ type: 'text', text }]);
  });

  it('splits plain text into runs and links', () => {
    expect(splitWebLinks('open https://a.com/x. thanks')).toEqual([
      { text: 'open ' },
      { text: 'https://a.com/x', href: 'https://a.com/x' },
      { text: '. thanks' },
    ]);
    expect(splitWebLinks('no links **here**')).toEqual([{ text: 'no links **here**' }]);
  });
  it('splits references out of plain text as prose reads them', () => {
    expect(splitWebLinks('see @artifact:a/b.png, and @space:personal/x.md')).toEqual([
      { text: 'see ' },
      { text: '@artifact:a/b.png', reference: 'artifact:a/b.png' },
      { text: ', and ' },
      { text: '@space:personal/x.md', reference: 'space:personal/x.md' },
    ]);
    expect(splitWebLinks('mail me@session:x')).toEqual([{ text: 'mail me@session:x' }]);
  });
  it('reads a code span as a reference only when it is exactly one', () => {
    expect(exactReference('@session:git')).toBe('session:git');
    expect(exactReference('@artifact:host/a.png')).toBe('artifact:host/a.png');
    expect(exactReference('@artifact:a.png.')).toBeUndefined();
    expect(exactReference('@a:x @b:y')).toBeUndefined();
    expect(exactReference('see @a:x')).toBeUndefined();
    expect(exactReference('src/a.ts')).toBeUndefined();
  });
  it('reads bold with either delimiter', () => {
    expect(parseInline('**bold** and __also__')).toEqual([
      { type: 'strong', children: [{ type: 'text', text: 'bold' }] },
      { type: 'text', text: ' and ' },
      { type: 'strong', children: [{ type: 'text', text: 'also' }] },
    ]);
  });

  it('reads italic, with bold nested inside it', () => {
    expect(parseInline('*a **b** c*')).toEqual([
      {
        type: 'em',
        children: [
          { type: 'text', text: 'a ' },
          { type: 'strong', children: [{ type: 'text', text: 'b' }] },
          { type: 'text', text: ' c' },
        ],
      },
    ]);
    expect(parseInline('_soft_')).toEqual([{ type: 'em', children: [{ type: 'text', text: 'soft' }] }]);
  });

  it('keeps intraword underscores and a spaced asterisk as text', () => {
    expect(parseInline('snake_case_name')).toEqual([{ type: 'text', text: 'snake_case_name' }]);
    expect(parseInline('2 * 3 * 4')).toEqual([{ type: 'text', text: '2 * 3 * 4' }]);
  });

  it('reads links, with markup in the label', () => {
    expect(parseInline('see [the **log**](https://example.com/a_b) here')).toEqual([
      { type: 'text', text: 'see ' },
      {
        type: 'link',
        href: 'https://example.com/a_b',
        children: [
          { type: 'text', text: 'the ' },
          { type: 'strong', children: [{ type: 'text', text: 'log' }] },
        ],
      },
      { type: 'text', text: ' here' },
    ]);
  });

  it('reads wrapped link targets and quoted titles without consuming following text', () => {
    expect(parseInline('[log]( <path> "title with ) inside" ) after')).toEqual([
      { type: 'link', href: 'path', children: [{ type: 'text', text: 'log' }] },
      { type: 'text', text: ' after' },
    ]);
    expect(parseInline('[empty]()')).toEqual([{ type: 'link', href: '', children: [{ type: 'text', text: 'empty' }] }]);
  });

  it('keeps a long malformed whitespace target literal', () => {
    const source = `[label](${' '.repeat(32_000)}unfinished`;
    expect(parseInline(source)).toEqual([{ type: 'text', text: source }]);
  });

  it('keeps brackets that are not a link as text', () => {
    expect(parseInline('[not a link] (x)')).toEqual([{ type: 'text', text: '[not a link] (x)' }]);
  });

  it('reads an image, and keeps an escaped bang as text before a link', () => {
    expect(parseInline('See ![Sunset over the ocean](out/sunset.png) here')).toEqual([
      { type: 'text', text: 'See ' },
      { type: 'image', src: 'out/sunset.png', alt: 'Sunset over the ocean' },
      { type: 'text', text: ' here' },
    ]);
    expect(parseInline('\\![a](b)')).toEqual([
      { type: 'text', text: '!' },
      { type: 'link', href: 'b', children: [{ type: 'text', text: 'a' }] },
    ]);
  });

  it('keeps long runs of unmatched brackets literal', () => {
    const source = '['.repeat(32_000);
    expect(parseInline(source)).toEqual([{ type: 'text', text: source }]);
  });

  it('preserves nested and escaped brackets in valid links', () => {
    expect(parseInline('[outer [inner] and \\] end](target)')).toEqual([
      { type: 'link', href: 'target', children: [{ type: 'text', text: 'outer [inner] and ] end' }] },
    ]);
  });

  it('shares the recursion limit through nested link labels', () => {
    let source = 'leaf';
    for (let index = 0; index < 100; index += 1) source = `[${source}](target)`;
    expect(parseInline(source)).toEqual([{ type: 'text', text: source }]);
  });

  it('still formats many short valid links and code spans', () => {
    const source = '[link](target) `code` '.repeat(1_000);
    const nodes = parseInline(source);
    expect(nodes.filter((node) => node.type === 'link')).toHaveLength(1_000);
    expect(nodes.filter((node) => node.type === 'code')).toHaveLength(1_000);
  });

  it('honours backslash escapes', () => {
    expect(parseInline('\\*not italic\\*')).toEqual([{ type: 'text', text: '*not italic*' }]);
  });
});
