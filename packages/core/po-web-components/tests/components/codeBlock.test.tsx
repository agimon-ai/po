import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { Markdown } from '../../src/exports';

const html = (node: Parameters<typeof renderToStaticMarkup>[0]): string => renderToStaticMarkup(node);

const fence = (language: string, ...lines: string[]): string => [`\`\`\`${language}`, ...lines, '```'].join('\n');

describe('Markdown fenced blocks', () => {
  it('renders a fence as a code block carrying its language', () => {
    const out = html(<Markdown text={fence('ts', 'const x = 1;')} />);
    expect(out).toContain('data-slot="code-block"');
    expect(out).toContain('data-language="ts"');
    expect(out).toContain('const x = 1;');
    // Colour arrives after the grammar chunk loads; the source is on screen first.
    expect(out).toContain('data-highlighted="false"');
  });

  it('offers a copy control on every block', () => {
    expect(html(<Markdown text={fence('', 'plain text')} />)).toContain('data-testid="copy-button"');
  });

  it('drops the trailing newline markdown adds to a fence', () => {
    expect(html(<Markdown text={fence('', 'one')} />)).not.toContain('one\n');
  });

  it('shows a mermaid fence as its source until the diagram renders', () => {
    const out = html(<Markdown text={fence('mermaid', 'graph TD;', '  A-->B;')} />);
    expect(out).toContain('data-language="mermaid"');
    expect(out).toContain('graph TD;');
    expect(out).not.toContain('mermaid-diagram');
  });

  it('keeps inline code out of the block treatment', () => {
    const out = html(<Markdown text="a `value` here" />);
    expect(out).not.toContain('data-slot="code-block"');
  });

  it('renders a hashline fence as anchored lines without the agent-only hashes', () => {
    const out = html(
      <Markdown
        text={fence(
          '',
          'Edited src/a.ts (2 ranges).',
          '@file src/a.ts#NEWTAG8',
          '[lines 4-7, was 4-5]',
          '4#abc|context line before',
          '[lines 20-21, was 18-20]',
          '20#mno|context before deletion',
        )}
      />,
    );
    expect(out).toContain('data-hashline="true"');
    expect(out).toContain('data-slot="hashline-lines"');
    expect(out).toContain('src/a.ts');
    expect(out).toContain('context line before');
    expect(out).toContain('>20<');
    for (const hash of ['#abc|', '#mno|', 'NEWTAG8']) expect(out).not.toContain(hash);
  });

  it('formats a language-tagged hashline fence with no file heading', () => {
    const out = html(<Markdown text={fence('ts', '4#abc|const x = 1;')} />);
    expect(out).toContain('data-language="ts"');
    expect(out).toContain('data-slot="hashline-lines"');
    expect(out).not.toContain('#abc|');
  });

  it('marks grep matches among context rows without the agent-only prefix', () => {
    const out = html(<Markdown text={fence('', '@file src/a.ts#a1b2c3d4', '   6#nsj|near', '>> 7#qwe|hit')} />);
    expect(out).toContain('data-match="true"');
    expect(out).toContain('<span class="sr-only">match </span>');
    for (const token of ['&gt;&gt;', '#nsj|', '#a1b2c3d4']) expect(out).not.toContain(token);
  });
});
