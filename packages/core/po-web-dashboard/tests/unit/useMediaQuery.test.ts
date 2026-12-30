// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';

import { useMediaQuery } from '../../src/web/lib/useMediaQuery';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

afterEach(() => vi.unstubAllGlobals());

function Probe() {
  return createElement('span', null, String(useMediaQuery('(max-width: 767px)')));
}

it('reads false where matchMedia is missing', async () => {
  vi.stubGlobal('matchMedia', undefined);
  const container = document.createElement('div');
  const root = createRoot(container);
  await act(async () => root.render(createElement(Probe)));
  expect(container.textContent).toBe('false');
  await act(async () => root.unmount());
});

it('re-renders when the query starts matching, and stops listening on unmount', async () => {
  const target = new EventTarget();
  let matches = false;
  const list = {
    get matches() {
      return matches;
    },
    addEventListener: target.addEventListener.bind(target),
    removeEventListener: vi.fn(target.removeEventListener.bind(target)),
  };
  vi.stubGlobal(
    'matchMedia',
    vi.fn(() => list),
  );
  const container = document.createElement('div');
  const root = createRoot(container);
  await act(async () => root.render(createElement(Probe)));
  expect(container.textContent).toBe('false');

  matches = true;
  await act(async () => target.dispatchEvent(new Event('change')));
  expect(container.textContent).toBe('true');

  await act(async () => root.unmount());
  expect(list.removeEventListener).toHaveBeenCalledWith('change', expect.any(Function));
});
