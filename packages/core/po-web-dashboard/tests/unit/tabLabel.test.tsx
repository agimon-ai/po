// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';

import { TabLabel } from '../../src/web/features/status/TabLabel';

it('loops only overflowing tab labels and cancels when no longer revealed', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const container = document.createElement('div');
  const root = createRoot(container);
  const render = (reveal: boolean) => act(() => root.render(<TabLabel label="Yara · po-developer" reveal={reveal} />));
  try {
    render(false);
    const viewport = container.firstElementChild!;
    const text = viewport.firstElementChild!;
    const cancel = vi.fn();
    const animate = vi.fn(() => ({ cancel }));
    Object.defineProperty(text, 'animate', { value: animate });
    Object.defineProperty(viewport, 'clientWidth', { value: 100 });
    let width = 90;
    Object.defineProperty(text, 'offsetWidth', { get: () => width });
    render(true);
    expect(animate).not.toHaveBeenCalled();
    render(false);
    width = 160;
    render(true);
    expect(animate).toHaveBeenCalledWith(
      expect.arrayContaining([{ transform: 'translateX(-60px)' }]),
      expect.objectContaining({ iterations: Infinity, direction: 'alternate' }),
    );
    render(false);
    expect(cancel).toHaveBeenCalled();
    vi.stubGlobal('matchMedia', () => ({ matches: true }));
    render(true);
    expect(animate).toHaveBeenCalledTimes(1);
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});
