// @vitest-environment jsdom
import { act, createElement, type ReactNode } from 'react';
import { afterEach, expect, it, vi } from 'vitest';

const lifecycle = vi.hoisted(() => ({
  focused: true,
  foreground: undefined as (() => void) | undefined,
  remove: vi.fn(),
}));
// Match the shared hooks and renderer to one React instance.
vi.mock('react', () => vi.importActual('../node_modules/react/index.js'));
vi.mock('@tanstack/react-store', () => vi.importActual('../node_modules/@tanstack/react-store/src/index.ts'));
vi.mock('@react-navigation/native', async () => {
  const { useEffect } = await import('react');
  return {
    useFocusEffect: (effect: () => () => void) =>
      useEffect(() => (lifecycle.focused ? effect() : undefined), [effect, lifecycle.focused]),
  };
});
vi.mock('react-native', () => ({
  AppState: {
    currentState: 'active',
    addEventListener: (_event: string, callback: () => void) => {
      lifecycle.foreground = callback;
      return { remove: lifecycle.remove };
    },
  },
}));
const sessions = vi.hoisted(() => ({ byId: {} as Record<string, unknown> }));
const homeContributions = vi.hoisted(() => ({
  entries: [] as import('@agimon-ai/po-web-dashboard/core').InstalledHomeContribution[],
}));
vi.mock('@agimon-ai/po-web-dashboard/core', async () => ({
  ...(await import('../../../core/po-web-dashboard/src/web/lib/homeReadState')),
  configureOfflineOutboxStorage: async () => undefined,
  purgeOutboxForAuthority: async () => undefined,
  sessionsStore: { state: sessions },
  useRailEntries: () => ({}),
  pluginHomeContributions: () => homeContributions.entries,
  webPluginRegistryForHost: () => ({ pluginHomeContributions: () => [] }),
  subscribeWebPluginRegistry: () => () => undefined,
  traceStore: <S>(_name: string, store: S) => store,
  qualifyHostId: (hostId: string, id: string) => `${hostId}/${id}`,
  splitHostId: (id: string) =>
    id.includes('/') ? { hostId: id.slice(0, id.indexOf('/')), localId: id.slice(id.indexOf('/') + 1) } : undefined,
}));
vi.mock('@agimon-ai/po-core/web', () =>
  vi.importActual('../../../core/po-core/src/web/services/hubRevisions/index.ts'),
);
vi.mock('@agimon-ai/po-core/native', async (importOriginal) => {
  const native = await importOriginal<typeof import('@agimon-ai/po-core/native')>();
  const { useMemo, useSyncExternalStore } = await import('react');
  return {
    ...native,
    ...(await vi.importActual('../../../core/po-core/src/web/services/hubRevisions/index.ts')),
    // Keep the hook on the same React instance as the test renderer.
    useT: () => {
      const locale = useSyncExternalStore(native.subscribeLocale, native.currentLocale);
      return useMemo(() => native.t.bind(undefined), [locale]);
    },
  };
});
vi.mock('../src/app/railWorkspaces', () => ({ useRailWorkspaces: () => [] }));
vi.mock('../src/app/sessionAvatars', () => ({ useSessionAvatars: () => ({}) }));

import { registerLocaleCatalog, resetLocaleForTests, setLocale } from '@agimon-ai/po-core/native';
import { setHubRevisions } from '@agimon-ai/po-core/web';
import { AppState } from 'react-native';

import { createHomeReader } from '../src/app/homeState';
import type { LiveRuntime } from '../src/app/liveRuntime';
import { useHome, useHomes } from '../src/app/useHome';

const snapshot = {
  version: 1,
  observedAt: '2026-01-01T00:00:00Z',
  sources: [],
  items: [],
  total: 0,
  counts: { decision: 0, failure: 0, blocked: 0, running: 0, queued: 0, paused: 0, completed: 0 },
};
const reader = () => {
  const read = vi.fn(
    async (_request: import('@agimon-ai/po-core/native').HomeRequest, _signal: AbortSignal) => snapshot,
  );
  const home = createHomeReader(read);
  home.setSupported(true);
  return { read, home, runtime: { home } as LiveRuntime };
};
async function mount(view: () => null) {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const { createRoot } = await vi.importActual<{
    createRoot: (container: Element) => { render: (node: ReactNode) => void; unmount: () => void };
  }>('../node_modules/react-dom/client.js');
  const root = createRoot(document.createElement('div'));
  const render = () => act(async () => root.render(createElement(view)));
  await render();
  return { render, unmount: () => act(async () => root.unmount()) };
}
const push = (revisions: Record<string, number>) => act(async () => setHubRevisions('use-home-test', revisions));
afterEach(() => {
  setHubRevisions('use-home-test', {});
  lifecycle.focused = true;
  AppState.currentState = 'active';
  sessions.byId = {};
  homeContributions.entries = [];
  resetLocaleForTests();
  vi.useRealTimers();
});

it('changes a source filter label without changing its id', async () => {
  homeContributions.entries = [
    {
      pluginId: 'task',
      id: 'tasks',
      order: 0,
      mount: { scope: 'host' },
      data: {
        version: 1,
        source: 'task_graph',
        label: 'Tasks',
        translateLabel: (t) => t('task.activityGroup.label', 'Tasks'),
      },
    },
  ];
  registerLocaleCatalog('zh-CN', { 'task.activityGroup.label': '任务' });
  let model!: ReturnType<typeof useHome>;
  const root = await mount(() => {
    model = useHome();
    return null;
  });
  try {
    expect(model.sources).toEqual([{ id: 'task_graph', label: 'Tasks' }]);
    await act(async () => setLocale('zh-CN'));
    expect(model.sources).toEqual([{ id: 'task_graph', label: '任务' }]);
  } finally {
    await root.unmount();
  }
});
it('refreshes on entry, foreground and host-qualified revisions without effect reruns or timers', async () => {
  vi.useFakeTimers();
  const a = reader();
  const cancel = vi.spyOn(a.home, 'cancel');
  let model!: ReturnType<typeof useHome>;
  const root = await mount(() => {
    model = useHome(a.runtime, {}, 'a');
    return null;
  });
  try {
    const refresh = model.refresh;
    expect(a.read).toHaveBeenCalledTimes(1);
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    await push({ 'b/host:home': 1 });
    expect(a.read).toHaveBeenCalledTimes(1);
    await push({ 'a/host:home': 1 });
    expect(a.read).toHaveBeenCalledTimes(2);
    expect(cancel).not.toHaveBeenCalled();
    expect(model.refresh).toBe(refresh);
    // Store loading/snapshot renders must not restart the focus effect or abort the request.
    let resolve!: (value: typeof snapshot) => void;
    a.read.mockImplementationOnce(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
    );
    await push({ 'a/host:home': 2 });
    const signal = a.read.mock.calls.at(-1)![1];
    await push({ 'a/host:home': 3 });
    expect(a.read).toHaveBeenCalledTimes(3);
    expect(signal.aborted).toBe(false);
    await act(async () => resolve(snapshot));
    expect(a.read).toHaveBeenCalledTimes(4);
    AppState.currentState = 'background';
    await act(async () => lifecycle.foreground!());
    await push({ 'a/host:home': 4 });
    expect(a.read).toHaveBeenCalledTimes(4);
    AppState.currentState = 'active';
    await act(async () => lifecycle.foreground!());
    expect(a.read).toHaveBeenCalledTimes(5);
    await act(async () => model.refresh());
    expect(a.read).toHaveBeenCalledTimes(6);
    lifecycle.focused = false;
    await root.render();
    await push({ 'a/host:home': 5 });
    expect(a.read).toHaveBeenCalledTimes(6);
    lifecycle.focused = true;
    await root.render();
    expect(a.read).toHaveBeenCalledTimes(7);
  } finally {
    await root.unmount();
    a.home.close();
  }
});

it('joins computers, refreshes only the notifying host, refreshes all manually and on foreground, and tracks replacements', async () => {
  const a = reader(),
    b = reader(),
    replacement = reader();
  const ask = (id: string, name: string) => ({
    summary: { id, name, awaitingInput: true, updatedAt: snapshot.observedAt, workspaceId: id.split('/')[0] + '/w' },
  });
  sessions.byId = { 'a/one': ask('a/one', 'Ask on A'), 'b/one': ask('b/one', 'Ask on B') };
  let runtimeB: LiveRuntime | undefined = b.runtime;
  let model!: ReturnType<typeof useHomes>;
  const cancelA = vi.spyOn(a.home, 'cancel');
  const root = await mount(() => {
    model = useHomes([
      { hostId: 'a', label: 'MacBook Pro', runtime: a.runtime },
      { hostId: 'b', label: 'Studio Mac', runtime: runtimeB },
    ]);
    return null;
  });
  try {
    expect(model.overview.rows.map((row) => [row.sessionId, row.hostLabel])).toEqual([
      ['a/one', 'MacBook Pro'],
      ['b/one', 'Studio Mac'],
    ]);
    const refresh = model.refresh;
    await root.render();
    expect(model.refresh).toBe(refresh);
    expect([a.read.mock.calls.length, b.read.mock.calls.length]).toEqual([1, 1]);
    await push({ 'b/host:home': 1 });
    expect([a.read.mock.calls.length, b.read.mock.calls.length]).toEqual([1, 2]);
    expect(cancelA).not.toHaveBeenCalled();
    await act(async () => model.refresh());
    expect([a.read.mock.calls.length, b.read.mock.calls.length]).toEqual([2, 3]);
    AppState.currentState = 'background';
    await act(async () => lifecycle.foreground!());
    await push({ 'b/host:home': 2 });
    expect([a.read.mock.calls.length, b.read.mock.calls.length]).toEqual([2, 3]);
    AppState.currentState = 'active';
    await act(async () => lifecycle.foreground!());
    expect([a.read.mock.calls.length, b.read.mock.calls.length]).toEqual([3, 4]);
    const oldSubscription = vi.spyOn(b.home.store, 'subscribe');
    const oldCancel = vi.spyOn(b.home, 'cancel');
    runtimeB = replacement.runtime;
    await root.render();
    expect(oldCancel).toHaveBeenCalledOnce();
    const before = b.read.mock.calls.length;
    await push({ 'b/host:home': 3 });
    expect(b.read).toHaveBeenCalledTimes(before);
    expect(replacement.read).toHaveBeenCalledTimes(2);
    expect(oldSubscription).not.toHaveBeenCalled();
    expect(model.refresh).not.toBe(refresh);
    runtimeB = undefined;
    await root.render();
    expect(model.overview.rows.map((row) => row.sessionId)).toEqual(['a/one']);
    expect(model.overview.complete).toBe(false);
    expect(model.overview.coverage).toContain('Studio Mac is offline');
  } finally {
    await root.unmount();
    a.home.close();
    b.home.close();
    replacement.home.close();
  }
});

it('Attention owns its filtered reader while legacy runtimes fall back to Home', async () => {
  const normal = reader(),
    attention = reader(),
    legacy = reader();
  const runtime = { ...normal.runtime, attentionHome: attention.home } as LiveRuntime;
  let single!: ReturnType<typeof useHome>;
  let joined!: ReturnType<typeof useHomes>;
  const root = await mount(() => {
    single = useHome(runtime, { source: 'tasks', workspaceId: 'w' }, 'a', true);
    joined = useHomes([{ hostId: 'b', label: 'Legacy', runtime: legacy.runtime }], true);
    return null;
  });
  try {
    expect(normal.read).not.toHaveBeenCalled();
    expect(attention.read).toHaveBeenCalledWith(
      { source: 'tasks', workspaceId: 'w', limit: 50 },
      expect.any(AbortSignal),
    );
    expect(legacy.read).toHaveBeenCalledTimes(1);
    await act(async () => {
      await single.refresh();
      await joined.refresh();
    });
    expect(attention.read).toHaveBeenCalledTimes(2);
    expect(legacy.read).toHaveBeenCalledTimes(2);
    await push({ 'a/host:home': 1 });
    expect(attention.read).toHaveBeenCalledTimes(3);
    expect(normal.read).not.toHaveBeenCalled();
  } finally {
    await root.unmount();
    normal.home.close();
    attention.home.close();
    legacy.home.close();
  }
});

it('reads a joined host when Home support arrives after focus without refreshing its peers', async () => {
  const a = reader(),
    b = reader();
  a.home.setSupported(null);
  const root = await mount(() => {
    useHomes([
      { hostId: 'a', label: 'A', runtime: a.runtime },
      { hostId: 'b', label: 'B', runtime: b.runtime },
    ]);
    return null;
  });
  try {
    expect(a.read).not.toHaveBeenCalled();
    expect(b.read).toHaveBeenCalledTimes(1);
    await act(async () => a.home.setSupported(true));
    expect(a.read).toHaveBeenCalledTimes(1);
    expect(b.read).toHaveBeenCalledTimes(1);
  } finally {
    await root.unmount();
    a.home.close();
    b.home.close();
  }
});

it('reads once on un-pause while focused and active, skips when blurred or backgrounded, and does not cancel a pull on pause', async () => {
  const a = reader();
  const cancel = vi.spyOn(a.home, 'cancel');
  let model!: ReturnType<typeof useHome>;
  const root = await mount(() => {
    model = useHome(a.runtime, {}, 'a');
    return null;
  });
  try {
    expect(a.read).toHaveBeenCalledTimes(1);
    // Pausing while focused does not rerun the focus effect or cancel a pull.
    await act(async () => a.home.pause());
    expect(cancel).not.toHaveBeenCalled();
    const pull = model.refresh();
    // Un-pausing while focused and active settles the pull and reads once.
    await act(async () => {
      a.home.resume();
      await pull;
    });
    expect(cancel).not.toHaveBeenCalled();
    expect(a.read).toHaveBeenCalledTimes(2);

    // Un-pausing while backgrounded does not read.
    await act(async () => a.home.pause());
    AppState.currentState = 'background';
    await act(async () => lifecycle.foreground!());
    await act(async () => a.home.resume());
    expect(a.read).toHaveBeenCalledTimes(2);

    // Un-pausing while blurred does not read.
    AppState.currentState = 'active';
    lifecycle.focused = false;
    await root.render();
    await act(async () => a.home.pause());
    await act(async () => a.home.resume());
    expect(a.read).toHaveBeenCalledTimes(2);
  } finally {
    await root.unmount();
    a.home.close();
  }
});
