// @vitest-environment jsdom
import { createRequire } from 'node:module';

import { act, createElement, type ReactNode } from 'react';
import { expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  devices: [
    { logicalDeviceId: 'phone', registrationId: 'first', label: 'Phone' },
    { logicalDeviceId: 'tablet', registrationId: 'second', label: 'Tablet' },
  ],
  sourceSessionId: 'source',
  select: vi.fn(),
  move: vi.fn(),
}));
vi.mock('../src/extensions/workspaces/sessions/(frontend)/_lib/useVoiceHandoff', () => ({
  useVoiceHandoff: () => state,
}));
const panel = '../src/extensions/(frontend)/setting/_components/VoiceDevicesPanel';
const { VoiceDevicesPanel } = await import(panel);

it('shows only host-scoped Voice destinations and never moves from Settings', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const { document } = globalThis as unknown as {
    document: {
      createElement(tag: string): {
        textContent: string;
        querySelectorAll(selector: string): ArrayLike<{ click(): void }>;
      };
    };
  };
  const host = document.createElement('div');
  const { createRoot } = createRequire(import.meta.url)('react-dom/client') as {
    createRoot(element: unknown): { render(node: ReactNode): void; unmount(): void };
  };
  const root = createRoot(host);
  const render = async (id: string) =>
    act(async () =>
      root.render(createElement(VoiceDevicesPanel, { activeSessionId: 'active', listSessions: () => [{ id }] })),
    );
  await render('other');
  expect(host.textContent).not.toContain('Tablet');
  await render('source');
  expect(host.textContent).toContain('Tablet');
  const tablet = host.querySelectorAll('[role="radio"]')[1];
  expect(tablet).toBeDefined();
  await act(async () => tablet?.click());
  expect(state.select).toHaveBeenCalledWith(state.devices[1]);
  expect(state.move).not.toHaveBeenCalled();
  await act(async () => root.unmount());
});
