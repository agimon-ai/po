// @vitest-environment jsdom
import { registerLocaleCatalog, resetLocaleForTests, setLocale } from '@agimon-ai/po-core/web';
import { TooltipProvider } from '@agimon-ai/po-web-components';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, it } from 'vitest';

import { remoteView } from '../../src/extensions/(frontend)/_components/Remote.fixture';
import { remoteAccessStore } from '../../src/extensions/(frontend)/_lib/remoteAccessStore';
import { RemoteRailStatus } from '../../src/extensions/(frontend)/fill/_components/RemoteRailStatus';
import type { RemoteAccessStateView } from '../../src/types/remoteAccess';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const OPEN_SELECTOR = '[data-testid="remote-access-open"]';
const CHINESE_LOCALE = 'zh-CN';
const SPOTS = ['elegant-action', 'elegant-banner', 'advanced-action', 'advanced-banner', 'desktop-action', 'unknown'];

const roots: Root[] = [];

afterEach(async () => {
  await act(async () => {
    for (const root of roots.splice(0)) root.unmount();
    resetLocaleForTests();
  });
  document.body.replaceChildren();
});

async function renderSpots(
  status: 'off' | 'on' | 'failed',
  overrides: Partial<RemoteAccessStateView> = {},
): Promise<HTMLElement> {
  remoteAccessStore.setState((state) => ({
    ...state,
    view: { ...remoteView, status, publicUrl: 'https://po.example', ...overrides },
  }));
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () =>
    root.render(
      <TooltipProvider>
        {SPOTS.map((spot) => (
          <div key={spot} data-rail-status={spot}>
            <RemoteRailStatus />
          </div>
        ))}
      </TooltipProvider>,
    ),
  );
  return container;
}

function spot(container: HTMLElement, name: string): HTMLElement {
  return container.querySelector<HTMLElement>(`[data-rail-status="${name}"]`)!;
}

it('announces a failure politely and marks it with an alert icon, not colour alone', async () => {
  const container = await renderSpots('failed');
  const action = spot(container, 'elegant-action');
  expect(action.querySelector('output[aria-live="polite"]')?.textContent).toBe('Remote access failed');
  expect(action.querySelector('[data-testid="remote-access-failed-icon"]')).not.toBeNull();
  expect(action.querySelector(OPEN_SELECTOR)?.getAttribute('aria-label')).toBe('Remote access failed');
});
it('draws only the markup of the spot it sits in, and nothing in a spot it does not know', async () => {
  const container = await renderSpots('on');
  expect(spot(container, 'elegant-action').querySelector(OPEN_SELECTOR)).not.toBeNull();
  // The rail button keeps Button's own focus ring, the 70% one every control shares.
  const ring = spot(container, 'elegant-action').querySelector(OPEN_SELECTOR)!.className;
  expect(ring).toContain('focus-visible:ring-po-green/70');
  expect(ring).not.toContain('ring-po-green/50');
  expect(spot(container, 'elegant-action').textContent).toContain('Remote access');
  expect(spot(container, 'elegant-action').querySelector('[data-testid="remote-access-live"]')).not.toBeNull();
  expect(spot(container, 'elegant-action').querySelector('[data-testid="remote-banner"]')).toBeNull();
  // The rail names the active method before the address (A2).
  expect(spot(container, 'elegant-banner').textContent).toContain(
    'Remote access on · Quick tunnel · po.example · 1 device',
  );
  expect(spot(container, 'advanced-action').querySelector('[data-testid="remote-access-live"]')).not.toBeNull();
  expect(spot(container, 'advanced-banner').textContent).toContain(
    'Remote access is on · Quick tunnel · po.example · 1 device paired',
  );
  expect(spot(container, 'desktop-action').querySelector('[data-testid="desktop-remote"]')).not.toBeNull();
  expect(spot(container, 'unknown').textContent).toBe('');
});

it('keeps the buttons but drops the banners while remote access is off', async () => {
  const container = await renderSpots('off');
  expect(container.querySelectorAll('[data-testid="remote-banner"]')).toHaveLength(0);
  expect(spot(container, 'elegant-action').querySelector(OPEN_SELECTOR)?.getAttribute('aria-label')).toBe(
    'Remote access is off',
  );
  expect(spot(container, 'advanced-action').querySelector(OPEN_SELECTOR)).not.toBeNull();
});

it('names the running Tailcat, not the saved Quick tunnel, and hides its dial address', async () => {
  const container = await renderSpots('on', { runningTunnel: { kind: 'tailcat' }, restartRequired: true });
  const banner = spot(container, 'elegant-banner').textContent!;
  expect(banner).toContain('Tailcat');
  expect(banner).not.toContain('Quick tunnel');
  expect(banner).not.toContain('po.example');
});
it('updates the rail banner and actions to Chinese when the locale changes', async () => {
  registerLocaleCatalog(CHINESE_LOCALE, {
    'remote.ui.remoteAccess': '远程访问',
    'remote.ui.bannerOn': '远程访问已开启',
    'remote.ui.accessOn': '远程访问已开启',
    'remote.ui.oneDevice': '{count} 台设备',
    'remote.ui.bannerPaired': '{status}{host} · 已配对 {devices}',
    'remote.ui.manage': '管理',
    'remote.ui.turnOff': '关闭',
    'remote.ui.onPaired': '远程访问已开启，已配对 {devices}',
    'remote.ui.remoteAccessIsOn': '远程访问已开启',
    'remote.transport.quick': '快速隧道',
  });
  const container = await renderSpots('on');
  await act(async () => setLocale(CHINESE_LOCALE));
  expect(spot(container, 'elegant-banner').textContent).toContain('远程访问已开启 · 快速隧道 · po.example · 1 台设备');
  expect(spot(container, 'advanced-banner').textContent).toContain(
    '远程访问已开启 · 快速隧道 · po.example · 已配对 1 台设备',
  );
  expect(spot(container, 'elegant-action').textContent).toContain('远程访问');
  expect(spot(container, 'elegant-action').querySelector(OPEN_SELECTOR)?.getAttribute('aria-label')).toBe(
    '远程访问已开启，已配对 1 台设备',
  );
  expect(spot(container, 'advanced-action').querySelector('button')?.getAttribute('aria-label')).toBe(
    '远程访问已开启，已配对 1 台设备',
  );
  expect(spot(container, 'elegant-banner').querySelector('[data-testid="remote-banner-open"]')?.textContent).toBe(
    '管理',
  );
  expect(spot(container, 'elegant-banner').querySelector('[data-testid="remote-banner-off"]')?.textContent).toBe(
    '关闭',
  );
  expect(spot(container, 'desktop-action').querySelector('button')?.getAttribute('aria-label')).toBe('远程访问已开启');
  await act(async () => setLocale('en'));
  expect(spot(container, 'elegant-banner').textContent).toContain(
    'Remote access on · Quick tunnel · po.example · 1 device',
  );
});
