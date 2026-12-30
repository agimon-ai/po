import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

import { PathText } from '../../src/components/PathText';

describe('PathText', () => {
  it('links absolute file paths the host accepts and leaves URLs, relative paths and refusals as text', () => {
    const onFileLink = vi.fn((path: string, _explicit?: boolean) => (path.includes('refused') ? undefined : () => {}));
    const out = renderToStaticMarkup(
      <PathText
        text={'saved: /tmp/s/a.png. Also /tmp/refused.png, https://x.io/b.png and src/c.ts\n/tmp/d.tar.gz'}
        onFileLink={onFileLink}
      />,
    );
    expect(onFileLink.mock.calls.map(([path, explicit]) => [path, explicit])).toEqual([
      ['/tmp/s/a.png', true],
      ['/tmp/refused.png', true],
      ['/tmp/d.tar.gz', true],
    ]);
    expect(out.match(/<button/g)).toHaveLength(2);
    expect(out).toContain('>/tmp/s/a.png</button>. Also /tmp/refused.png, https://x.io/b.png');
    expect(out).toContain('>/tmp/d.tar.gz</button>');
  });

  it('is plain text without a handler', () => {
    expect(renderToStaticMarkup(<PathText text="/tmp/a.png" />)).toBe('/tmp/a.png');
  });
});
