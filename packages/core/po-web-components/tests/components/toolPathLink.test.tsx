import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

// One case calls the component as a function; useT then reads the i18n store without a renderer.
vi.mock('react', async (original) => ({
  ...(await original<typeof import('react')>()),
  useSyncExternalStore: (_subscribe: unknown, read: () => unknown) => read(),
  useCallback: (callback: unknown) => callback,
}));

import { ToolPathLink } from '../../src/components/ToolPathLink';

describe('tool path links', () => {
  it('keeps a path plain when the host cannot open it', () => {
    const out = renderToStaticMarkup(<ToolPathLink path="src/file.ts" />);
    expect(out).toContain('<span data-slot="tool-path" data-testid="tool-path"');
    // The folder truncates before the filename, and the full path stays in the tooltip.
    expect(out).toContain('title="src/file.ts"');
    expect(out).toContain('<span class="min-w-0 shrink truncate">src/</span>');
    expect(out).toContain('<span class="max-w-full shrink-0 truncate">file.ts</span>');
    expect(out).not.toContain('<button');
    expect(out).toContain('inline-flex');
    expect(out).toContain('max-w-full');
    expect(out).toContain('min-w-0');
  });

  it('keeps a bare filename whole', () => {
    const out = renderToStaticMarkup(<ToolPathLink path="README.md" />);
    expect(out).not.toContain('shrink truncate">');
    expect(out).toContain('README.md</span>');
  });

  it('renders an explicit button and forwards the host action without invoking it on render', () => {
    const onOpen = vi.fn();
    const element = ToolPathLink({
      path: 'src/<file>.ts',
      onOpen,
      className: 'custom-path',
      'data-testid': 'read-path',
    });
    const out = renderToStaticMarkup(element);
    expect(out).toContain('<button type="button"');
    expect(out).toContain('data-testid="read-path"');
    expect(out).toContain('title="open src/&lt;file&gt;.ts"');
    expect(out).toContain('custom-path');
    expect(out).toContain('min-h-6');
    expect(out).toContain('max-w-full');
    expect(onOpen).not.toHaveBeenCalled();
    expect(element.props.onClick).toBe(onOpen);
  });
});
