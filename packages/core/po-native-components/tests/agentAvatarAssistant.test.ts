/// <reference lib="dom" />
// @vitest-environment jsdom
import { act, createElement, type ReactNode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

type HostProps = { children?: ReactNode; testID?: string; accessibilityLabel?: string };
vi.mock('react-native', () => ({
  View: ({ children, testID, accessibilityLabel }: HostProps) =>
    createElement('div', { 'data-testid': testID, 'aria-label': accessibilityLabel }, children),
  Text: ({ children }: HostProps) => createElement('span', null, children),
  Image: () => createElement('img'),
}));
// Style entries are both called and spread, so hand back an empty style either way.
vi.mock('react-native-unistyles', () => ({
  StyleSheet: { create: () => new Proxy({}, { get: () => () => ({}) }) },
}));
vi.mock('../src/icons/icons', () => ({
  SparklesIcon: () => createElement('i', { 'data-icon': 'sparkles' }),
  UsersIcon: () => createElement('i', { 'data-icon': 'users' }),
}));
vi.mock('../src/components/Dot', () => ({ Dot: () => createElement('b', { 'data-testid': 'state-dot' }) }));

import { AgentAvatar } from '../src/components/AgentAvatar';

const domClient = 'react-dom/client';
const { createRoot }: { createRoot(container: Element): { render(children: ReactNode): void; unmount(): void } } =
  await import(domClient);
let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  container = document.createElement('div');
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
});

const label = () => container.querySelector('[data-testid="agent-avatar"]')?.getAttribute('aria-label');

it('keeps a normal avatar round with no mark', async () => {
  await act(async () => root.render(createElement(AgentAvatar, { name: 'Faris', state: 'running' })));
  expect(label()).toBe('Faris, running');
  expect(container.querySelector('[data-icon]')).toBeNull();
  expect(container.querySelector('[data-testid="state-dot"]')).not.toBeNull();
});

it('marks an assistant with sparkles and names it', async () => {
  await act(async () => root.render(createElement(AgentAvatar, { name: 'Faris', assistant: true, size: 'xl' })));
  expect(label()).toBe('Faris, assistant');
  expect(container.querySelector('[data-testid="assistant-mark-assistant"] [data-icon="sparkles"]')).not.toBeNull();
});

it('marks a coordinator with people and names it', async () => {
  await act(async () => root.render(createElement(AgentAvatar, { name: 'Faris', coordinator: true, size: 'lg' })));
  expect(label()).toBe('Faris, coordinator assistant');
  expect(container.querySelector('[data-testid="assistant-mark-coordinator"] [data-icon="users"]')).not.toBeNull();
});

it('shows a hollow dormant dot in place of the state dot', async () => {
  await act(async () =>
    root.render(createElement(AgentAvatar, { name: 'Faris', assistant: true, dormant: true, state: 'running' })),
  );
  expect(label()).toBe('Faris, assistant, dormant');
  expect(container.querySelector('[data-testid="agent-avatar-dormant"]')).not.toBeNull();
  expect(container.querySelector('[data-testid="state-dot"]')).toBeNull();
});
