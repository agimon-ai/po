import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

import { MessageMarkdown } from '../../src/web/features/session/MessageMarkdown';

describe('MessageMarkdown references', () => {
  it('draws a claimed file reference as a chip, asking without the explicit path', () => {
    const onFileLink = vi.fn((label: string) =>
      label === 'artifact:plans/plan.md' || label === 'space:personal/brief.md' ? () => {} : undefined,
    );
    const html = renderToStaticMarkup(
      createElement(MessageMarkdown, {
        sessionId: 's1',
        onFileLink,
        text: 'See @artifact:plans/plan.md, `@space:personal/brief.md` and @artifact:missing.md.',
      }),
    );
    expect(html).toContain('aria-label="@artifact:plans/plan.md"');
    expect(html).toMatch(/<span class="truncate">plan\.md<\/span>/u);
    expect(html).toContain('aria-label="@space:personal/brief.md"');
    expect(html).toMatch(/<span class="truncate">brief\.md<\/span>/u);
    // Unclaimed stays the text it was.
    expect(html).toContain('@artifact:missing.md.');
    expect(html.match(/data-testid="reference-chip"/gu)).toHaveLength(2);
    // A one-argument call: the explicit path would let a generic preview claim `space:` first.
    for (const call of onFileLink.mock.calls) expect(call).toHaveLength(1);
  });
  it.each(['@artifact:', 'artifact:'])('uses the artifact resolver and Markdown label for %s links', (prefix) => {
    const reference = 'artifact:reviews/run notes.md';
    const onFileLink = vi.fn((path: string) => (path === reference ? () => {} : undefined));
    const html = renderToStaticMarkup(
      createElement(MessageMarkdown, {
        sessionId: 's1',
        onFileLink,
        text: `See [Acceptance **evidence**](${prefix}reviews/run%20notes.md), [missing](${prefix}missing.md) and [web](https://example.com).`,
      }),
    );
    expect(onFileLink.mock.calls).toEqual([[reference], ['artifact:missing.md']]);
    expect(html.match(/data-testid="reference-chip"/gu)).toHaveLength(1);
    expect(html).toContain('aria-label="Acceptance evidence"');
    expect(html).toContain(`title="@${reference}"`);
    expect(html).toContain('>Acceptance evidence</span>');
    expect(html).toContain(' missing and <a href="https://example.com"');
    expect(html).not.toContain('href="@artifact:');
  });
});
