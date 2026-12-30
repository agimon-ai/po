import type { ReactElement } from 'react';
import { describe, expect, it, vi } from 'vitest';

import { MediaViewerDialog } from '../../src/components/MediaViewerDialog';
import { ViewableImage } from '../../src/components/ViewableImage';

// ViewableImage is called as a function so its click can be driven without a DOM.
const hooks = vi.hoisted(() => ({ value: undefined as unknown }));
vi.mock('react', async (original) => ({
  ...(await original<typeof import('react')>()),
  useState: () => [hooks.value, (next: unknown) => (hooks.value = next)],
  // useT reads the i18n store; without a catalog it returns the English fallback.
  useSyncExternalStore: (_subscribe: unknown, read: () => unknown) => read(),
  useCallback: (callback: unknown) => callback,
}));

type Element = ReactElement<Record<string, unknown> & { children?: Element[] }>;

const render = () =>
  (ViewableImage({ src: 'data:image/png;base64,AA', alt: 'Shot' }) as Element).props.children as [Element, Element];

describe('ViewableImage', () => {
  it('opens the full-screen viewer on click and closes it again', () => {
    const [button, dialog] = render();
    expect(dialog.type).toBe(MediaViewerDialog);
    expect(dialog.props.media).toBeUndefined();

    (button.props.onClick as () => void)();
    const opened = render()[1];
    expect(opened.props.media).toEqual({ kind: 'image', title: 'Shot', url: 'data:image/png;base64,AA' });

    (opened.props.onClose as () => void)();
    expect(render()[1].props.media).toBeUndefined();
  });
});
