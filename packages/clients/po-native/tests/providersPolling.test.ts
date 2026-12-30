// @vitest-environment jsdom
import { setHubRevisions } from '@agimon-ai/po-core/web';
import type { LoginFlowSnapshot } from '@agimon-ai/po-web-dashboard/types';
import { act, createElement, type ReactNode } from 'react';
import { beforeEach, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({
  readProviderSharing: vi.fn(),
  NOT_INSTALLED: 'not-installed',
  readLogin: vi.fn(),
  listProviders: vi.fn(),
  startLogin: vi.fn(),
  answerLogin: vi.fn(),
  cancelLogin: vi.fn(),
  logoutProvider: vi.fn(),
  foreground: undefined as (() => void) | undefined,
}));
// Use one React and renderer version across the native shell and shared core hook.
vi.mock('react', () => vi.importActual('../../../core/po-core/node_modules/react/index.js'));
vi.mock('@agimon-ai/po-core/web', () =>
  vi.importActual('../../../core/po-core/src/web/services/hubRevisions/index.ts'),
);
vi.mock('@agimon-ai/po-core/native', async () => ({
  ...(await vi.importActual('../../../core/po-core/src/web/services/hubRevisions/index.ts')),
  useT:
    () =>
    (_key: string, text: string, values: Record<string, string> = {}) =>
      text.replace(/\{(\w+)\}/g, (_, name) => values[name] ?? name),
  t: (_key: string, text: string, values: { count: string }) => text.replace('{count}', values.count),
}));
vi.mock('@agimon-ai/po-web-dashboard/core', async () => ({
  ...(await vi.importActual('../../../core/po-web-dashboard/src/web/lib/setupChecklist.ts')),
  ...(await vi.importActual('../../../core/po-web-dashboard/src/web/lib/providerRequests.ts')),
}));
vi.mock('../src/services/deviceTrust', () => ({ currentSession: () => ({ hostId: 'host-a' }) }));
vi.mock('@react-navigation/native', async () => {
  const { useEffect } = await import('react');
  return { useFocusEffect: (effect: () => (() => void) | undefined) => useEffect(effect, [effect]) };
});
vi.mock('react-native', () => ({
  View: ({ children }: { children: ReactNode }) => children,
  Text: ({ children }: { children: ReactNode }) => children,
  ScrollView: ({ children }: { children: ReactNode }) => children,
  Pressable: ({ children }: { children: ReactNode }) => children,
  AppState: {
    currentState: 'active',
    addEventListener: (_event: string, listener: () => void) => {
      api.foreground = listener;
      return { remove: vi.fn() };
    },
  },
}));
vi.mock('react-native-unistyles', () => ({ StyleSheet: { create: () => ({}) } }));
vi.mock('@agimon-ai/po-native-components', () => ({
  Badge: ({ children }: { children: ReactNode }) => children,
  Button: ({ children }: { children: ReactNode }) => children,
  Input: () => null,
  KebabIcon: () => null,
  Sheet: () => null,
  SheetContent: () => null,
}));
vi.mock('../src/screens/SettingsScreen', () => ({ ErrorLine: () => null }));
vi.mock('../src/services/settingsApi', () => api);

import { AppState } from 'react-native';

import { type ProvidersModel, ProvidersScreen, providersSummary, useProviders } from '../src/screens/ProvidersScreen';

const flow: LoginFlowSnapshot = {
  id: 'login',
  providerId: 'test',
  providerName: 'Test',
  type: 'oauth',
  status: 'running',
  events: [],
};

beforeEach(() => {
  vi.resetAllMocks();
  api.listProviders.mockResolvedValue({ providers: [] });
  api.readProviderSharing.mockResolvedValue({ error: 'not-installed' });
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  AppState.currentState = 'active';
});

const { createRoot } = await vi.importActual<{
  createRoot: (container: Element) => { render: (node: ReactNode) => void; unmount: () => void };
}>('../../../core/po-web-dashboard/node_modules/react-dom/client.js');

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function mountProviders(hostId: string) {
  let model!: ProvidersModel;
  const root = createRoot(document.createElement('div'));
  function View({ host }: { host: string }): null {
    model = useProviders(host);
    return null;
  }
  const render = (host: string) => act(async () => root.render(createElement(View, { host })));
  await render(hostId);
  return {
    get model() {
      return model;
    },
    render,
    unmount: () => act(async () => root.unmount()),
  };
}

it('fetches on host-qualified pushes, not timers, refreshes after actions on old hosts, and ignores disposed replies', async () => {
  vi.useFakeTimers();
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  let model!: ProvidersModel;
  function View(): null {
    model = useProviders();
    return null;
  }
  api.startLogin.mockResolvedValue({ flow });
  api.readLogin.mockResolvedValue({ flow: { ...flow, events: [] } });
  api.answerLogin.mockResolvedValue({ flow });
  const root = createRoot(document.createElement('div'));
  try {
    await act(async () => root.render(createElement(View)));
    await act(async () => model.begin('test', 'oauth'));
    expect(api.readLogin).toHaveBeenCalledTimes(1);
    expect(model.flow).toBe(flow);
    expect(api.readProviderSharing).toHaveBeenCalledWith('host-a');
    expect(model.sharing).toBeNull();
    expect(model.sharingError).toBe('');
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(api.readLogin).toHaveBeenCalledTimes(1);
    await act(async () => setHubRevisions('native-providers-test', { 'host-b/host:providers': 1 }));
    expect(api.readLogin).toHaveBeenCalledTimes(1);
    await act(async () => setHubRevisions('native-providers-test', { 'host-a/host:providers': 1 }));
    expect(api.readLogin).toHaveBeenCalledTimes(2);
    await act(async () => model.answer('prompt', 'code'));
    expect(api.readLogin).toHaveBeenCalledTimes(3);
    const beforeBackground = model.flow;
    AppState.currentState = 'background';
    await act(async () => api.foreground!());
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(api.readLogin).toHaveBeenCalledTimes(3);
    let resolve!: (result: { flow: LoginFlowSnapshot }) => void;
    api.readLogin.mockReturnValue(
      new Promise((done) => {
        resolve = done;
      }),
    );
    AppState.currentState = 'active';
    await act(async () => api.foreground!());
    expect(api.readLogin).toHaveBeenCalledTimes(4);
    await act(async () => root.unmount());
    resolve({ flow: { ...flow, events: [{ type: 'progress', message: 'stale' }] } });
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(model.flow).toBe(beforeBackground);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    await act(async () => root.unmount());
    setHubRevisions('native-providers-test', {});
    vi.useRealTimers();
  }
});

it('keeps the same flow after poll and cancel errors, and holds the lock through answer reconciliation', async () => {
  api.startLogin.mockResolvedValue({ flow });
  api.readLogin.mockResolvedValueOnce({ error: 'Poll unavailable' });
  api.cancelLogin.mockResolvedValue({ error: 'Cancel unavailable' });
  const page = await mountProviders('a');
  try {
    await act(async () => page.model.begin('test', 'oauth'));
    expect(page.model.flow).toBe(flow);
    expect(page.model.statusError).toBe('Poll unavailable');
    await act(async () => page.model.cancel());
    expect(api.cancelLogin).toHaveBeenCalledWith(flow.id, 'a');
    expect(page.model.flow).toBe(flow);
    expect(page.model.statusError).toBe('Cancel unavailable');
    api.readLogin.mockResolvedValueOnce({ flow });
    await act(async () => page.model.retryStatus());
    expect(api.readLogin).toHaveBeenLastCalledWith(flow.id, 'a');
    expect(page.model.statusError).toBe('');

    const answer = deferred<{ flow: LoginFlowSnapshot }>();
    const read = deferred<{ error: string }>();
    api.answerLogin.mockReturnValue(answer.promise);
    api.readLogin.mockReturnValueOnce(read.promise);
    await act(async () => {
      page.model.answer('prompt', 'code');
      page.model.answer('prompt', 'duplicate');
      page.model.cancel();
    });
    await act(async () => answer.resolve({ flow }));
    expect(page.model.busy).toBe(true);
    await act(async () => {
      page.model.answer('prompt', 'duplicate');
      page.model.cancel();
    });
    expect(api.answerLogin).toHaveBeenCalledExactlyOnceWith(flow.id, 'prompt', 'code', 'a');
    expect(api.cancelLogin).toHaveBeenCalledTimes(1);
    await act(async () => read.resolve({ error: 'Answer status unavailable' }));
    expect(page.model.busy).toBe(false);
    expect(page.model.flow).toBe(flow);
    expect(page.model.statusError).toBe('Answer status unavailable');
  } finally {
    await page.unmount();
  }
});

it('discards stale reads, flow replies, callbacks and timers across host switches including a return to the same host', async () => {
  vi.useFakeTimers();
  const aProviders = deferred<{ error: string }>();
  const aSharing = deferred<{ settings: { providers: []; peers: [] } }>();
  const aCancel = deferred<{ error: string }>();
  const aPoll = deferred<{ flow: LoginFlowSnapshot }>();
  const timedFlow = { ...flow, pollIntervalMs: 1_000 };
  api.listProviders.mockReturnValueOnce(aProviders.promise);
  api.readProviderSharing.mockReturnValueOnce(aSharing.promise);
  api.startLogin.mockResolvedValueOnce({ flow: timedFlow });
  api.readLogin.mockResolvedValueOnce({ flow: timedFlow }).mockReturnValueOnce(aPoll.promise);
  api.cancelLogin.mockReturnValueOnce(aCancel.promise);
  const page = await mountProviders('a');
  try {
    await act(async () => page.model.begin('test', 'oauth'));
    await act(async () => vi.advanceTimersByTimeAsync(1_000));
    expect(api.readLogin).toHaveBeenCalledTimes(2);
    const old = page.model;
    await act(async () => old.cancel());
    await page.render('b');
    expect(page.model.flow).toBeNull();
    expect(page.model.busy).toBe(false);
    await page.render('a');
    await act(async () => {
      old.signOut('test');
      old.begin('test', 'oauth');
      aProviders.resolve({ error: 'Stale providers' });
      aSharing.resolve({ settings: { providers: [], peers: [] } });
      aCancel.resolve({ error: 'Stale cancel' });
      aPoll.resolve({ flow: { ...timedFlow, status: 'failed' } });
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(api.listProviders.mock.calls).toEqual([['a'], ['b'], ['a']]);
    expect(api.readProviderSharing.mock.calls).toEqual([['a'], ['b'], ['a']]);
    expect(api.startLogin).toHaveBeenCalledTimes(1);
    expect(api.logoutProvider).not.toHaveBeenCalled();
    expect(api.readLogin).toHaveBeenCalledTimes(2);
    expect(page.model).toMatchObject({ providers: [], sharing: null, error: '', flow: null, statusError: '' });
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    await page.unmount();
    vi.useRealTimers();
  }
});

it('does not count fallback credentials or Po features as connected models', () => {
  const provider = { id: 'test', name: 'Test', methods: [], authenticated: { type: 'oauth' as const } };
  expect(
    providersSummary([
      provider,
      { ...provider, authenticated: { type: 'api_key', source: 'fallback' } },
      { ...provider, kind: 'po-feature' },
    ]),
  ).toBe('1 connected');
});

it('shows plugin requests once in the Codex row and only prompts for missing requested access', async () => {
  const container = document.createElement('div');
  const root = createRoot(container);
  const requests = [
    {
      capability: 'connectors',
      scopes: ['api.connectors.read', 'api.connectors.invoke'],
      pluginIds: ['@agimon-ai/po-voice'],
    },
  ];
  const noop = vi.fn();
  const render = async (status: 'ready' | 'missing_scope' | 'signed_out', empty = false) => {
    await act(async () =>
      root.render(
        createElement(ProvidersScreen, {
          providers: [
            {
              id: 'openai-codex',
              name: 'OpenAI Codex',
              methods: [{ type: 'oauth', label: 'Sign in' }],
              ...(status === 'signed_out' ? {} : { authenticated: { type: 'oauth', source: 'stored' } }),
              poFeatures: { status, requests: empty ? [] : requests },
            },
          ],
          sharing: { providers: [{ id: 'openai-codex', shared: true }], peers: [] },
          error: '',
          flow: null,
          busy: false,
          begin: noop,
          answer: noop,
          cancel: noop,
          close: noop,
          signOut: noop,
          onRetry: noop,
        }),
      ),
    );
    return container.textContent;
  };
  const request = 'Voice requests connector read and invoke access.';
  const hint = 'Sign in again to allow this access.';
  const available = await render('signed_out');
  expect(available).toContain('OpenAI Codex' + request + 'Sign in');
  expect(available).not.toContain('Legacy');
  const connected = await render('ready');
  expect(connected).toContain('Shared. Change sharing on this computer' + request);
  expect(connected).not.toContain(hint);
  expect(await render('missing_scope')).toContain(request + hint);
  expect(await render('missing_scope', true)).not.toContain(hint);
  expect(noop).not.toHaveBeenCalled();
  await act(async () => root.unmount());
});
