// @vitest-environment jsdom
import { act, createElement, type ReactNode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const fake = vi.hoisted(() => ({
  focused: true,
  status: vi.fn(),
  request: vi.fn(),
  openSettings: vi.fn(),
  getItem: vi.fn(),
  setItem: vi.fn(),
  log: vi.fn(),
  listeners: new Set<(state: string) => void>(),
}));
vi.mock('react-native', () => ({
  AppState: {
    addEventListener: (_event: string, listener: (state: string) => void) => {
      fake.listeners.add(listener);
      return { remove: () => fake.listeners.delete(listener) };
    },
  },
  Linking: { openSettings: fake.openSettings },
}));
vi.mock('@react-navigation/native', () => ({ useIsFocused: () => fake.focused }));
vi.mock('expo-secure-store', () => ({ getItemAsync: fake.getItem, setItemAsync: fake.setItem }));
vi.mock('../src/services/logExport', () => ({ recordNativeLog: fake.log }));
vi.mock('../src/services/nativePush', () => ({
  getNativePushPermissionStatus: fake.status,
  requestNativePushPermission: fake.request,
}));
vi.mock('@agimon-ai/po-native-components', async () => {
  const { createElement } = await import('react');
  return {
    CtaCard: (props: {
      description: string;
      notice?: string;
      action: string;
      onAction: () => void;
      dismissLabel: string;
      onDismiss: () => void;
    }) =>
      createElement(
        'section',
        null,
        props.description,
        props.notice,
        createElement('button', { onClick: props.onAction }, props.action),
        createElement('button', { onClick: props.onDismiss }, props.dismissLabel),
      ),
  };
});

import { NotificationAskWhenOff } from '../src/app/NotificationAskWhenOff';

let container: HTMLElement;
let root: { render: (node: ReactNode) => void; unmount: () => void };
const render = () => act(async () => root.render(createElement(NotificationAskWhenOff)));
const press = (label: string) =>
  act(async () => [...container.querySelectorAll('button')].find((item) => item.textContent === label)!.click());

beforeEach(async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.resetAllMocks();
  fake.focused = true;
  fake.getItem.mockResolvedValue(null);
  fake.setItem.mockResolvedValue(undefined);
  fake.status.mockResolvedValue({ state: 'requestable' });
  const { createRoot } = await vi.importActual<{ createRoot: (container: Element) => typeof root }>(
    '../node_modules/react-dom/client.js',
  );
  container = document.createElement('div');
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  expect(fake.listeners.size).toBe(0);
});

it('asks on load, shows the system prompt only after a tap, and leaves once granted', async () => {
  await render();
  expect(container.textContent).toContain('Turn on notifications');
  expect(fake.request).not.toHaveBeenCalled();
  fake.request.mockResolvedValue({ state: 'granted' });
  await press('Turn on notifications');
  expect(fake.request).toHaveBeenCalledOnce();
  expect(container.textContent).toBe('');
});

it('stays hidden when notifications are already on', async () => {
  fake.status.mockResolvedValue({ state: 'granted' });
  await render();
  expect(container.textContent).toBe('');
});

it('sends a blocked phone to Settings and clears when it comes back allowed', async () => {
  fake.status.mockResolvedValue({ state: 'denied' });
  await render();
  await press('Open Settings');
  expect(fake.openSettings).toHaveBeenCalledOnce();
  expect(fake.request).not.toHaveBeenCalled();
  fake.status.mockResolvedValue({ state: 'granted' });
  await act(async () => fake.listeners.forEach((listener) => listener('active')));
  expect(container.textContent).toBe('');
});

it('remembers Not now', async () => {
  await render();
  await press('Not now');
  expect(container.textContent).toBe('');
  expect(fake.setItem).toHaveBeenCalledWith('po.notification-ask-dismissed', '1');
});

it('never asks again after Not now', async () => {
  fake.getItem.mockResolvedValue('1');
  await render();
  expect(container.textContent).toBe('');
  expect(fake.status).not.toHaveBeenCalled();
});

it('says so when the request fails and can be tried again', async () => {
  await render();
  fake.request.mockRejectedValueOnce(new Error('no'));
  await press('Turn on notifications');
  expect(container.textContent).toContain('Could not update notification permission.');
  fake.request.mockResolvedValueOnce({ state: 'granted' });
  await press('Turn on notifications');
  expect(container.textContent).toBe('');
});
