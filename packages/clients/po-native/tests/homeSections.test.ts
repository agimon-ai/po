// @vitest-environment jsdom
import { railSession } from '@agimon-ai/po-web-dashboard/testing';
import { Store } from '@tanstack/react-store';
import { act, createElement, type ReactNode } from 'react';
import { expect, it, vi } from 'vitest';

const renders = vi.hoisted(() => new Map<string, number>());
vi.mock('react-native', async () => {
  const { createElement } = await import('react');
  const View = ({ children }: { children?: ReactNode }) => createElement('div', null, children);
  return {
    View,
    ScrollView: View,
    FlatList: View,
    RefreshControl: () => null,
    Text: ({ children }: { children?: ReactNode }) => {
      if (typeof children === 'string') renders.set(children, (renders.get(children) ?? 0) + 1);
      return createElement('span', null, children);
    },
  };
});
vi.mock('react-native-unistyles', () => ({
  StyleSheet: { create: () => new Proxy({}, { get: () => () => ({}) }) },
  useUnistyles: () => ({ rt: { insets: { top: 0, bottom: 0 } } }),
}));
vi.mock('@agimon-ai/po-web-dashboard/core', async () => ({
  configureOfflineOutboxStorage: async () => undefined,
  purgeOutboxForAuthority: async () => undefined,
  // The real model, without the web modules the barrel would pull in.
  ...(await vi.importActual<object>('../../../core/po-web-dashboard/src/web/lib/homeActivity')),
  ...(await vi.importActual<object>('../../../core/po-web-dashboard/src/web/lib/setupChecklist')),
  ...(await vi.importActual<object>('../../../core/po-web-dashboard/src/web/lib/homeTabs')),
  useRenderTrace: () => {},
}));
vi.mock('@agimon-ai/po-native-components', async () => {
  const { createElement } = await import('react');
  const View = ({ children }: { children?: ReactNode }) => createElement('div', null, children);
  const Empty = () => null;
  return {
    AgentAvatar: Empty,
    AlertIcon: Empty,
    Button: ({ children, onPress, testID }: { children?: ReactNode; onPress?: () => void; testID?: string }) =>
      createElement('button', { 'data-testid': testID, onClick: onPress }, children),
    CheckIcon: Empty,
    Dot: Empty,
    EmptyState: ({ title }: { title: string }) => createElement('p', null, title),
    fontOf: Empty,
    HostTag: Empty,
    MessageIcon: Empty,
    Panel: View,
    Spinner: Empty,
    ListRow: ({ title, description, onPress }: { title?: ReactNode; description?: ReactNode; onPress?: () => void }) =>
      createElement('button', { onClick: onPress }, title, description),
    SectionLabel: ({ children }: { children: string }) => {
      renders.set(children, (renders.get(children) ?? 0) + 1);
      return createElement('h2', null, children);
    },
  };
});
vi.mock('../src/components/ConnectCard', () => ({ ConnectCard: () => null }));
vi.mock('../src/components/RestoreCard', () => ({ RestoreCard: () => null }));
vi.mock('../src/components/DashboardTiles', () => ({ DashboardTiles: () => null }));
vi.mock('../src/components/CollapsibleTabs', async () => {
  const { createElement } = await import('react');
  return {
    CollapsibleTabs: ({
      header,
      tabs,
    }: {
      header: ReactNode;
      tabs: { key: string; label: string; waiting?: number; content: ReactNode }[];
    }) =>
      createElement(
        'main',
        null,
        header,
        tabs.map((tab) =>
          createElement('section', { key: tab.key, title: tab.label, 'data-waiting': tab.waiting }, tab.content),
        ),
      ),
  };
});
vi.mock('../src/components/HomeTabWidgets', async () => {
  const { createElement } = await import('react');
  return {
    HomeTabWidgets: ({ tab }: { tab: { title: string } }) => createElement('p', null, 'widgets of ' + tab.title),
  };
});
vi.mock('../src/components/TabBar', () => ({ TAB_BAR_CLEARANCE: 0 }));

import { keepEqual } from '../src/screens/homeModel';
import { HomeScreen, type HomeView } from '../src/screens/HomeScreen';

it('isolates section renders: what waits, today and the header each re-render only for their own facts', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  renders.clear();
  const view = new Store<HomeView>({
    workspaces: [
      { id: 'w', name: 'Workspace', root: '/', available: true, legacy: false, sessions: [railSession({ id: 's' })] },
    ],
    activity: {
      summary: 'Summary',
      coverage: 'Checked',
      earlier: false,
      waiting: [{ id: 'a', name: 'Asking', detail: 'Waiting for your input', target: { sessionId: 's' } }],
      activity: [{ id: 'r', at: '09:00', name: 'Row', outcome: 'Running', tone: 'green', target: { sessionId: 's' } }],
    },
  });
  const { createRoot } = await vi.importActual<{
    createRoot: (container: Element) => { render: (node: ReactNode) => void; unmount: () => void };
  }>('../node_modules/react-dom/client.js');
  const root = createRoot(document.createElement('div'));
  const update = async (change: (next: HomeView) => void) => {
    await act(async () =>
      view.setState((previous) => {
        const next = structuredClone(previous);
        change(next);
        return keepEqual(previous, next);
      }),
    );
  };
  try {
    await act(async () =>
      root.render(createElement(HomeScreen, { view, sentFromPhone: false, onOpenSession: () => {} })),
    );
    const before = new Map(renders);
    await update((next) => {
      next.activity!.activity[0]!.outcome = 'Finished';
    });
    expect(renders.get('Today')).toBe(before.get('Today')! + 1);
    for (const key of ['Home', 'Summary', 'Waiting on you', 'Getting started'])
      expect(renders.get(key)).toBe(before.get(key));
    const afterToday = new Map(renders);
    await update((next) => {
      next.activity!.waiting[0]!.detail = 'Waiting for approval · 1';
    });
    expect(renders.get('Waiting on you')).toBe(afterToday.get('Waiting on you')! + 1);
    for (const key of ['Home', 'Today', 'Getting started']) expect(renders.get(key)).toBe(afterToday.get(key));
    const afterWaiting = new Map(renders);
    // Session transport metadata changes none of the displayed facts.
    await update((next) => {
      next.workspaces = next.workspaces.map((workspace) => ({
        ...workspace,
        sessions: workspace.sessions.map((session) => ({ ...session, updatedAt: '2026-01-02T00:00:00Z' })),
      }));
    });
    expect(renders).toEqual(afterWaiting);
  } finally {
    await act(async () => root.unmount());
  }
});

it('pages what waits five at a time, and leaves the section out while nothing waits', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const asks = (count: number) =>
    Array.from({ length: count }, (_, index) => ({
      id: `a${String(index)}`,
      name: `agent-${String(index + 1)}`,
      detail: 'Waiting for your input',
      target: { sessionId: 's' },
    }));
  const view = new Store<HomeView>({
    workspaces: [],
    activity: { summary: 'Summary', coverage: 'Checked', earlier: false, waiting: asks(7), activity: [] },
  });
  const { createRoot } = await vi.importActual<{
    createRoot: (container: Element) => { render: (node: ReactNode) => void; unmount: () => void };
  }>('../node_modules/react-dom/client.js');
  const container = document.createElement('div');
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(createElement(HomeScreen, { view, sentFromPhone: false, onOpenSession: () => {} })),
    );
    expect(container.textContent).toContain('agent-5');
    expect(container.textContent).not.toContain('agent-6');
    expect(container.textContent).toContain('1–5 of 7');
    await act(async () => container.querySelector<HTMLElement>('[data-testid="home-waiting-next"]')!.click());
    expect(container.textContent).toContain('agent-7');
    expect(container.textContent).not.toContain('agent-5');
    // Answered elsewhere: the second page is gone, so the first shows, without a pager.
    await act(async () =>
      view.setState((previous) => ({ ...previous, activity: { ...previous.activity!, waiting: asks(2) } })),
    );
    expect(container.textContent).toContain('agent-2');
    expect(container.querySelector('[data-testid="home-waiting-next"]')).toBeNull();
    await act(async () =>
      view.setState((previous) => ({ ...previous, activity: { ...previous.activity!, waiting: [] } })),
    );
    expect(container.textContent).not.toContain('Waiting on you');
  } finally {
    await act(async () => root.unmount());
  }
});

it('asks for a model, then leaves three days after first use once the required steps are done', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const day = 24 * 60 * 60 * 1000;
  const view = new Store<HomeView>({ workspaces: [], modelConnected: false, firstHomeAt: Date.now() - 10 * day });
  const { createRoot } = await vi.importActual<{
    createRoot: (container: Element) => { render: (node: ReactNode) => void; unmount: () => void };
  }>('../node_modules/react-dom/client.js');
  const container = document.createElement('div');
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(createElement(HomeScreen, { view, sentFromPhone: false, onOpenSession: () => {} })),
    );
    expect(container.textContent).toContain('Po needs one before it can answer.');
    expect(container.textContent).toContain('1 of 4 done');
    await act(async () => view.setState((previous) => ({ ...previous, modelConnected: true })));
    expect(container.textContent).not.toContain('Getting started');
    await act(async () => view.setState((previous) => ({ ...previous, firstHomeAt: Date.now() - day })));
    expect(container.textContent).toContain('2 of 4 done');
  } finally {
    await act(async () => root.unmount());
  }
});

it('offers a quiet Organization chart entry under the title only when the app gives one', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const view = new Store<HomeView>({ workspaces: [] });
  const { createRoot } = await vi.importActual<{
    createRoot: (container: Element) => { render: (node: ReactNode) => void; unmount: () => void };
  }>('../node_modules/react-dom/client.js');
  const container = document.createElement('div');
  const root = createRoot(container);
  const onOpenOrgChart = vi.fn();
  try {
    await act(async () =>
      root.render(createElement(HomeScreen, { view, sentFromPhone: false, onOpenSession: () => {} })),
    );
    expect(container.textContent).not.toContain('Organization chart');
    await act(async () =>
      root.render(createElement(HomeScreen, { view, sentFromPhone: false, onOpenSession: () => {}, onOpenOrgChart })),
    );
    const button = [...container.querySelectorAll('button')].find((item) => item.textContent === 'Organization chart');
    expect(button).toBeDefined();
    await act(async () => button!.click());
    expect(onOpenOrgChart).toHaveBeenCalledOnce();
  } finally {
    await act(async () => root.unmount());
  }
});

it('offers a generic sign-in action only while a Cloud session has expired', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const { createRoot } = await vi.importActual<{
    createRoot: (container: Element) => { render: (node: ReactNode) => void; unmount: () => void };
  }>('../node_modules/react-dom/client.js');
  const container = document.createElement('div');
  const root = createRoot(container);
  const onSignInAgain = vi.fn();
  const props = { sentFromPhone: false, onOpenSession: vi.fn() };
  try {
    await act(async () => root.render(createElement(HomeScreen, { ...props, onSignInAgain })));
    const button = [...container.querySelectorAll('button')].find((item) =>
      item.textContent?.includes('Sign in again'),
    );
    expect(button?.textContent).toBe('Sign in againYour Po Cloud session expired.');
    await act(async () => button!.click());
    expect(onSignInAgain).toHaveBeenCalledOnce();
    expect(props.onOpenSession).not.toHaveBeenCalled();
    await act(async () => root.render(createElement(HomeScreen, props)));
    expect(container.textContent).not.toContain('Sign in again');
  } finally {
    await act(async () => root.unmount());
  }
});

it('keeps coverage with the summary and decisions before recovery, health and Today', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const { createRoot } = await vi.importActual<{
    createRoot: (container: Element) => { render: (node: ReactNode) => void; unmount: () => void };
  }>('../node_modules/react-dom/client.js');
  const container = document.createElement('div');
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        createElement(HomeScreen, {
          sentFromPhone: false,
          onOpenSession: vi.fn(),
          activity: {
            operations: true,
            summary: '1 blocked · 1 needs you',
            coverage: 'Partial coverage',
            waiting: [],
            activity: [],
            earlier: false,
          },
          decisions: 'Publish?',
          blockers: 'Recovering',
          health: 'Team health',
          appsSlot: 'Other apps',
        }),
      ),
    );
    expect(container.textContent).toMatch(
      /^Home1 blocked · 1 needs youPartial coveragePublish\?RecoveringTeam healthToday.*Other apps/,
    );
    expect(container.textContent?.match(/Partial coverage/g)).toHaveLength(1);
  } finally {
    await act(async () => root.unmount());
  }
});

it('puts Today first and the assistant tabs after it, and stays plain while signed out or unserved', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const waiting = [{ id: 'a', name: 'Asking', detail: 'Waiting for your input', target: { sessionId: 's' } }];
  const activity = { summary: 'Summary', coverage: 'Checked', earlier: false, waiting, activity: [] };
  const onAskPo = vi.fn();
  const tabs = [
    {
      key: 'launch',
      label: 'Launch',
      tab: { id: 'launch', title: 'Launch', requestedBy: 'person' as const, widgets: [] },
    },
  ];
  const { createRoot } = await vi.importActual<{
    createRoot: (container: Element) => { render: (node: ReactNode) => void; unmount: () => void };
  }>('../node_modules/react-dom/client.js');
  const container = document.createElement('div');
  const root = createRoot(container);
  const show = (props: object) =>
    act(async () =>
      root.render(
        createElement(HomeScreen, { activity, sentFromPhone: true, onOpenSession: () => {}, onAskPo, ...props }),
      ),
    );
  try {
    await show({ tabs });
    const pages = [...container.querySelectorAll('section')];
    expect(pages.map((page) => page.title)).toEqual(['Today', 'Launch']);
    expect(pages[0]!.dataset.waiting).toBe('1');
    expect(pages[0]!.textContent).toContain('Waiting on you');
    expect(pages[1]!.textContent).toContain('widgets of Launch');
    await act(async () => pages[1]!.querySelector('button')!.click());
    expect(onAskPo).toHaveBeenCalledOnce();
    await show({});
    expect(container.querySelector('section')).toBeNull();
    expect(container.textContent).toContain('Waiting on you');
    await show({ tabs, connect: {} });
    expect(container.querySelector('section')).toBeNull();
  } finally {
    await act(async () => root.unmount());
  }
});
