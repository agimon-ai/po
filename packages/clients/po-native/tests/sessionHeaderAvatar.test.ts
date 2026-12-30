/// <reference lib="dom" />
// @vitest-environment jsdom
import { act, createElement, type ReactNode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const calls = vi.hoisted(() => ({
  image: vi.fn(),
}));

vi.mock('react-native', () => ({
  Image: (props: { source?: { uri?: string }; onError?: () => void }) => {
    calls.image(props);
    return createElement('img', { src: props.source?.uri });
  },
  Text: ({ children }: { children?: ReactNode }) => createElement('span', null, children),
}));

vi.mock('react-native-unistyles', () => ({
  StyleSheet: { create: () => ({}) },
}));

vi.mock('@agimon-ai/po-native-components', () => ({
  fontOf: () => 'sans',
}));

vi.mock('@agimon-ai/po-web-dashboard/core', () => ({
  configureOfflineOutboxStorage: async () => undefined,
  purgeOutboxForAuthority: async () => undefined,
  personaInitials: (name: string) =>
    name
      .split(/[-_.\s]+/u)
      .filter(Boolean)
      .slice(0, 2)
      .map((part) => part.charAt(0).toUpperCase())
      .join(''),
}));

import { SessionHeaderAvatar } from '../src/app/SessionHeaderAvatar';

const domClient = 'react-dom/client';
const { createRoot }: { createRoot(container: Element): { render(children: ReactNode): void; unmount(): void } } =
  await import(domClient);

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.clearAllMocks();
  container = document.createElement('div');
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
});

it('renders header avatar image, falls back to initials on error, and recovers on new URI', async () => {
  const firstUri = 'data:image/png;base64,FIRST';
  const nextUri = 'data:image/png;base64,NEXT';

  await act(async () => root.render(createElement(SessionHeaderAvatar, { agent: 'Ponytail', avatarUrl: firstUri })));
  expect(container.querySelector('img')?.getAttribute('src')).toBe(firstUri);
  expect(container.textContent).toBe('');

  const lastImage = calls.image.mock.lastCall?.[0] as { onError?: () => void };
  await act(async () => lastImage.onError?.());

  expect(container.querySelector('img')).toBeNull();
  expect(container.textContent).toBe('P');

  await act(async () => root.render(createElement(SessionHeaderAvatar, { agent: 'Ponytail', avatarUrl: nextUri })));
  expect(container.querySelector('img')?.getAttribute('src')).toBe(nextUri);
  expect(container.textContent).toBe('');
});
