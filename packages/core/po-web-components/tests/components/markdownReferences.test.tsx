import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

import { Markdown } from '../../src/exports';

const chip = (reference: string) =>
  reference.startsWith('session:') ? <b data-ref={reference}>{reference.slice('session:'.length)}</b> : undefined;

describe('Markdown references', () => {
  it('draws @scheme:value references in prose with the caller renderer', () => {
    const html = renderToStaticMarkup(
      <Markdown text="Tell @session:git the branch is cut, then @session:release-notes." renderReference={chip} />,
    );
    expect(html).toContain('<b data-ref="session:git">git</b> the branch is cut');
    // Trailing punctuation stays in the sentence.
    expect(html).toContain('<b data-ref="session:release-notes">release-notes</b>.');
  });

  it('keeps references the renderer declines and email-like text as plain text', () => {
    const html = renderToStaticMarkup(
      <Markdown text={'Ask @artifact:plan.md, or me@session:x.'} renderReference={chip} />,
    );
    expect(html).toContain('@artifact:plan.md');
    expect(html).not.toContain('href="po-reference:');
    expect(html).not.toContain('data-ref');
  });

  it('draws a code span that is exactly one reference, and leaves any other code alone', () => {
    // Would claim the declined reference; a recognised reference must never reach it.
    const onFileLink = vi.fn((text: string) => (text === '@artifact:plan.md' ? () => undefined : undefined));
    const html = renderToStaticMarkup(
      <Markdown
        text={[
          'Ask `@session:git`.',
          'Not `@session:git,` or `see @session:git` or `@session:a @session:b`.',
          'Declined `@artifact:plan.md` stays code.',
          '```\n@session:git\n```',
        ].join('\n\n')}
        renderReference={chip}
        onFileLink={onFileLink}
      />,
    );
    expect(html).toContain('Ask <b data-ref="session:git">git</b>.');
    expect(html.match(/data-ref=/g)).toHaveLength(1);
    expect(html).toContain('>@session:git,</code>');
    expect(html).toContain('>see @session:git</code>');
    expect(html).toContain('>@artifact:plan.md</code>');
    expect(onFileLink).not.toHaveBeenCalledWith('@artifact:plan.md');
    // Code that is not exactly one reference keeps the ordinary inline-file path.
    expect(onFileLink).toHaveBeenCalledWith('see @session:git');
  });

  it('keeps inline code as code without a reference renderer', () => {
    expect(renderToStaticMarkup(<Markdown text="`@session:git`" />)).toContain('>@session:git</code>');
  });

  it('leaves the prose alone without a renderer', () => {
    const html = renderToStaticMarkup(<Markdown text="Tell @session:git." />);
    expect(html).toContain('Tell @session:git.');
    expect(html).not.toContain('<a');
  });
  it('leaves rejected or malformed artifact destinations as text, never browser links', () => {
    const renderReference = vi.fn(() => undefined);
    const onFileLink = vi.fn(() => undefined);
    const html = renderToStaticMarkup(
      <Markdown
        text="[without a match](@artifact:folder/missing.md) and [bad encoding](artifact:folder/%zz.md)"
        renderReference={renderReference}
        onFileLink={onFileLink}
      />,
    );
    expect(html).toContain('without a match and bad encoding');
    expect(html).not.toContain('<a');
    expect(renderReference).toHaveBeenCalledExactlyOnceWith('artifact:folder/missing.md', 'without a match');
    expect(onFileLink).not.toHaveBeenCalled();
  });
});
