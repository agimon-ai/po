// @vitest-environment jsdom
import { t } from '@agimon-ai/po-core/web';
import { act, createElement, type ReactNode } from 'react';
import { expect, it, vi } from 'vitest';

import { useBrowseConfig } from '../../src/extensions/(frontend)/setting/_components/useBrowseConfig';
import { useBrowserProfiles } from '../../src/extensions/(frontend)/setting/_components/useBrowserProfiles';

const domClient = 'react-dom/client';
const { createRoot }: { createRoot(container: Element): { render(children: ReactNode): void; unmount(): void } } =
  await import(domClient);
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

async function mount<T>(hook: () => T) {
  const latest: { current?: T } = {};
  function Probe() {
    latest.current = hook();
    return null;
  }
  const root = createRoot(document.createElement('div'));
  await act(async () => root.render(createElement(Probe)));
  return { latest, unmount: () => act(async () => root.unmount()) };
}

it('ignores Retry while the settings read is still in flight', async () => {
  let answer: (response: Response) => void = () => undefined;
  const request = vi.fn(() => new Promise<Response>((resolve) => (answer = resolve)));
  const { latest, unmount } = await mount(() => useBrowseConfig(t, { request, requestWithStepUp: request }));
  await act(async () => {
    latest.current?.onRetry();
    latest.current?.onRetry();
  });
  expect(request).toHaveBeenCalledTimes(1);
  await act(async () => answer(Response.json({ values: {}, hashes: { host: 'h' } })));
  expect(latest.current?.loading).toBe(false);
  await unmount();
});

it('keeps why a delete was refused after the list reloads', async () => {
  const request = vi.fn(async () => Response.json({ profiles: [{ name: 'work', inUse: true }] }));
  const requestWithStepUp = vi.fn(async () => new Response(null, { status: 409 }));
  const { latest, unmount } = await mount(() => useBrowserProfiles(t, { request, requestWithStepUp }));
  await act(async () => latest.current?.onConfirmDelete('work'));
  expect(requestWithStepUp).toHaveBeenCalledWith('/api/plugins/browse/profiles/work', { method: 'DELETE' });
  expect(request).toHaveBeenCalledTimes(2);
  expect(latest.current?.deleteError).toBe('This profile is open in a browser. Close it, then delete it.');
  expect(latest.current?.deleting).toBeUndefined();
  await unmount();
});
