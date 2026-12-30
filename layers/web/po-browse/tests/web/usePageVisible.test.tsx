// @vitest-environment jsdom
import { act, createElement, type ReactNode } from 'react';
import { expect, it } from 'vitest';

import { usePageVisible } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/usePageVisible';

const domClient = 'react-dom/client';
const { createRoot }: { createRoot(container: Element): { render(children: ReactNode): void; unmount(): void } } =
  await import(domClient);
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

function Probe() {
  return createElement('span', null, usePageVisible() ? 'visible' : 'hidden');
}

it('pauses while the browser tab is hidden and resumes when it shows again', async () => {
  const host = document.createElement('div');
  const root = createRoot(host);
  let hidden = false;
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
  await act(async () => root.render(createElement(Probe)));
  expect(host.textContent).toBe('visible');
  hidden = true;
  await act(async () => document.dispatchEvent(new Event('visibilitychange')));
  expect(host.textContent).toBe('hidden');
  hidden = false;
  await act(async () => document.dispatchEvent(new Event('visibilitychange')));
  expect(host.textContent).toBe('visible');
  await act(async () => root.unmount());
});
