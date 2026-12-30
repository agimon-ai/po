/// <reference lib="dom" />
// @vitest-environment jsdom
import { act, createElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const appState = vi.hoisted(() => ({ listeners: [] as ((state: string) => void)[] }));
const registry = vi.hoisted(() => ({ groups: [] as unknown[], listeners: new Set<() => void>() }));
vi.mock('react-native', () => ({
  AppState: {
    currentState: 'active',
    addEventListener: (_event: string, listener: (state: string) => void) => {
      appState.listeners.push(listener);
      return { remove: () => appState.listeners.splice(appState.listeners.indexOf(listener), 1) };
    },
  },
  Text: ({ children }: { children: ReactNode }) => children,
  View: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('react-native-unistyles', () => ({ StyleSheet: { create: () => ({}) } }));
vi.mock('@agimon-ai/po-native-components', async () => {
  const { createElement: h } = await import('react');
  return {
    ActivityIcon: () => null,
    IconColorContext: { Provider: ({ children }: { children: ReactNode }) => children },
    fontOf: () => 'sans',
    LoadingState: ({ label }: { label: string }) => h('span', { 'data-state': 'loading' }, label),
    EmptyState: ({ title, action }: { title: string; action?: { label: string; onAction: () => void } }) =>
      h(
        'span',
        { 'data-state': 'empty' },
        title,
        action ? h('button', { onClick: action.onAction }, action.label) : null,
      ),
  };
});
vi.mock('@agimon-ai/po-core/native', () => ({
  useT: () => (_key: string, text: string) => text,
}));
vi.mock('@agimon-ai/po-web-dashboard/core', () => ({
  pluginActivityGroups: () => registry.groups,
  subscribeWebPluginRegistry: (listener: () => void) => {
    registry.listeners.add(listener);
    return () => registry.listeners.delete(listener);
  },
}));

import {
  pendingActivityGroups,
  PendingGroupCard,
  refreshActivityGroup,
  useActivityGroupRefresh,
  type GroupRefreshState,
} from '../src/components/ActivityPendingGroups';

const translate = (_key: string, text: string) => text;

describe('pendingActivityGroups', () => {
  it('lists an actionable group the dock hides only when it can refresh', () => {
    const refresh = vi.fn(async () => undefined);
    const contributions = [
      { name: 'approval', keys: 'g a', label: (t: typeof translate) => t('approval.label', 'Approval'), refresh },
      { name: 'question', keys: 'g q' },
    ];
    expect(pendingActivityGroups(['approval', 'question'], [], contributions as never, translate)).toEqual([
      { name: 'approval', label: 'Approval', refresh },
    ]);
    expect(pendingActivityGroups(['approval'], ['approval'], contributions as never, translate)).toEqual([]);
    expect(pendingActivityGroups([], [], contributions as never, translate)).toEqual([]);
  });
});

describe('refreshActivityGroup', () => {
  afterEach(() => {
    registry.groups = [];
  });

  it('refreshes only the named group, for the session an approval notification names', async () => {
    const approval = vi.fn(async () => undefined);
    const other = vi.fn(async () => undefined);
    registry.groups = [
      { name: 'approval', keys: 'g a', refresh: approval },
      { name: 'other', keys: 'g o', refresh: other },
    ];
    refreshActivityGroup('host/s1', 'approval');
    expect(approval).toHaveBeenCalledWith('host/s1');
    expect(other).not.toHaveBeenCalled();
  });

  it('swallows a transport failure and ignores groups that cannot refresh', async () => {
    registry.groups = [
      { name: 'approval', keys: 'g a', refresh: vi.fn(async () => Promise.reject(new Error('offline'))) },
    ];
    expect(() => refreshActivityGroup('s1', 'approval')).not.toThrow();
    registry.groups = [{ name: 'approval', keys: 'g a' }];
    expect(() => refreshActivityGroup('s1', 'approval')).not.toThrow();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
});

/** A small sheet stand-in: the hook and the pending card, as ActivitySheet wires them. */
function Harness({ open, sessionId, loaded }: { open: boolean; sessionId: string; loaded: () => boolean }) {
  const { states, retry } = useActivityGroupRefresh(sessionId, open);
  const pending = loaded() ? [] : pendingActivityGroups(['approval'], [], registry.groups as never, translate);
  if (!open) return null;
  return createElement(
    'div',
    null,
    loaded() ? 'Approval card' : null,
    ...pending.map((group) =>
      createElement(PendingGroupCard, {
        key: group.name,
        group,
        state: states[group.name] as GroupRefreshState | undefined,
        onRetry: () => retry(group.name),
      }),
    ),
    pending.length === 0 && !loaded() ? 'Nothing supervised yet' : null,
  );
}

describe('Activity sheet waiting-group hydration', () => {
  let node: HTMLDivElement;
  let root: { render: (element: unknown) => void; unmount: () => void };
  beforeEach(async () => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    const client = 'react-dom/client';
    const { createRoot } = await import(client);
    node = document.createElement('div');
    root = createRoot(node);
    appState.listeners.length = 0;
  });
  afterEach(() => {
    act(() => root.unmount());
    registry.groups = [];
  });

  it('refreshes on open, shows a loading row instead of the empty state, then the card once loaded', async () => {
    let loaded = false;
    let finish: () => void = () => undefined;
    const refresh = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finish = () => {
            loaded = true;
            resolve();
          };
        }),
    );
    registry.groups = [{ name: 'approval', keys: 'g a', label: 'Approval', refresh }];
    const render = () =>
      act(async () => root.render(createElement(Harness, { open: true, sessionId: 's1', loaded: () => loaded })));
    await render();
    expect(refresh).toHaveBeenCalledWith('s1');
    expect(node.textContent).toContain('Loading waiting request...');
    expect(node.textContent).not.toContain('Nothing supervised yet');
    await act(async () => finish());
    await render();
    expect(node.textContent).toBe('Approval card');
  });

  it('offers a retry when the refresh settles with nothing loaded, and refreshes again on foreground', async () => {
    const refresh = vi.fn(async () => undefined);
    registry.groups = [{ name: 'approval', keys: 'g a', label: 'Approval', refresh }];
    await act(async () => root.render(createElement(Harness, { open: true, sessionId: 's1', loaded: () => false })));
    await act(async () => undefined);
    expect(node.textContent).toContain('This request may have been answered elsewhere.');
    expect(node.textContent).not.toContain('Nothing supervised yet');
    await act(async () => node.querySelector('button')!.click());
    expect(refresh).toHaveBeenCalledTimes(2);
    await act(async () => appState.listeners.forEach((listener) => listener('active')));
    expect(refresh).toHaveBeenCalledTimes(3);
  });

  it('loads a late approval once, retries failure and unsubscribes when closed', async () => {
    const refresh = vi.fn(async () => {
      throw new Error('offline');
    });
    const render = (open: boolean) =>
      act(async () => root.render(createElement(Harness, { open, sessionId: 'host/s1', loaded: () => false })));
    await render(true);
    expect(node.textContent).toContain('Approval');
    registry.groups = [{ name: 'approval', keys: 'g a', refresh }];
    const notify = () => act(async () => registry.listeners.forEach((listener) => listener()));
    await notify();
    await notify();
    expect(refresh).toHaveBeenCalledExactlyOnceWith('host/s1');
    await act(async () => node.querySelector('button')!.click());
    expect(refresh).toHaveBeenCalledTimes(2);
    await render(false);
    expect(registry.listeners.size).toBe(0);
  });

  it('does not refresh while the sheet is closed', async () => {
    const refresh = vi.fn(async () => undefined);
    registry.groups = [{ name: 'approval', keys: 'g a', label: 'Approval', refresh }];
    await act(async () => root.render(createElement(Harness, { open: false, sessionId: 's1', loaded: () => false })));
    expect(refresh).not.toHaveBeenCalled();
    expect(appState.listeners).toHaveLength(0);
  });
});
