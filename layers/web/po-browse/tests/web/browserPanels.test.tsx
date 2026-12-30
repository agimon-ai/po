// @vitest-environment jsdom
import type { WebPluginSlotProps } from '@agimon-ai/po-core/web';
import { act, createElement, type ReactNode } from 'react';
import { afterEach, expect, it, vi } from 'vitest';

import {
  BrowserLivePanel,
  browserComposerContext,
  browserLiveTab,
  switchLiveTab,
} from '../../src/extensions/workspaces/sessions/(frontend)/_components/BrowserLivePanel';
import {
  BrowsersPanel,
  browsersTab,
} from '../../src/extensions/workspaces/sessions/(frontend)/_components/BrowsersPanel';

const { store } = vi.hoisted(() => {
  const tab = { id: 'tab-1', title: 'Checkout', url: 'https://shop.test/checkout', current: true, lastAccessedAt: 0 };
  const identity = {
    id: 'ext',
    name: 'My Chrome',
    state: 'active' as const,
    window: 'headed' as const,
    lastUsedAt: 1_800_000_000_000,
    tabs: [tab],
  };
  return {
    store: {
      identity,
      tab,
      live: true,
      interact: vi.fn(async () => 'unsupported' as const),
      close: vi.fn(async () => undefined),
      manage: vi.fn(async () => undefined),
      snapshot: vi.fn(async () => ({ ok: false as const, message: 'Snapshot failed' })),
      view: { current: undefined as undefined | Record<string, unknown> },
      asleep: {
        id: 'nap',
        name: 'Nap',
        state: 'asleep' as const,
        window: 'headless' as const,
        lastUsedAt: 0,
        tabs: [tab],
      },
      frame: vi.fn(async () => ({ state: 'ok' as const, seq: 1, src: 'data:image/png;base64,AA==' })),
      sent: [] as Array<{ sessionId: string; payload: Record<string, unknown> }>,
      listeners: new Map<string, (payload: unknown) => void>(),
      sendEnabled: false,
      unlistenCalls: 0,
    },
  };
});
vi.mock('../../src/extensions/workspaces/sessions/(frontend)/_lib/browseActivityStore', () => ({
  browseActivitySource: { subscribe: () => () => undefined },
  fetchBrowseFrame: store.frame,
  findBrowseTab: () => (store.live ? { identity: store.identity, tab: store.tab } : { identity: store.identity }),
  interactBrowse: store.interact,
  listenBrowseLiveFrames: (_sessionId: string, viewerId: string, listener: (payload: unknown) => void) => {
    store.listeners.set(viewerId, listener);
    return () => {
      store.unlistenCalls += 1;
      if (store.listeners.get(viewerId) === listener) store.listeners.delete(viewerId);
    };
  },
  sendBrowseLiveFrame: (sessionId: string, payload: Record<string, unknown>) => {
    store.sent.push({ sessionId, payload });
    return store.sendEnabled;
  },
  closeBrowse: store.close,
  manageBrowse: store.manage,
  takeBrowseSnapshot: store.snapshot,
  useBrowseActivity: () => ({
    busy: {},
    loaded: true,
    contained: false,
    identities: [store.identity, store.asleep],
    hidden: [],
  }),
}));
vi.mock('../../src/extensions/workspaces/sessions/(frontend)/_components/BrowsersPanelView', () => ({
  FramePlaceholder: () => 'unavailable',
  BrowsersPanelView: (props: Record<string, unknown>) => {
    store.view.current = props;
    return null;
  },
}));

const domClient = 'react-dom/client';
const { createRoot }: { createRoot(container: Element): { render(children: ReactNode): void; unmount(): void } } =
  await import(domClient);
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

afterEach(() => {
  store.live = true;
  store.sendEnabled = false;
  store.sent.length = 0;
  store.listeners.clear();
  store.unlistenCalls = 0;
  Object.defineProperty(document, 'hidden', { configurable: true, value: false });
  store.interact.mockClear();
  store.frame.mockClear();
});

it('names the page the person is watching, and swaps live tabs without closing the one just opened', () => {
  const opened = { identity: store.identity, tab: store.tab };
  expect(browserComposerContext('s1', opened)).toMatchObject({
    kind: 'browser-tab',
    id: 'ext/tab-1',
    label: 'My Chrome · Checkout',
  });
  store.live = false;
  expect(browserComposerContext('s1', opened).content).toContain('https://shop.test/checkout');
  const tab = browserLiveTab(store.identity, store.tab);
  expect(tab).toMatchObject({
    id: 'browse-live-ext-tab-1',
    label: 'My Chrome › Checkout',
    retainComposer: true,
    composerAside: true,
  });
  const open = vi.fn();
  const close = vi.fn();
  switchLiveTab(opened, opened, open, close);
  expect(close).not.toHaveBeenCalled();
  switchLiveTab(opened, { ...opened, tab: { ...store.tab, id: 'tab-2' } }, open, close);
  expect(close).toHaveBeenCalledWith('browse-live-ext-tab-1');
  expect(open).toHaveBeenCalledTimes(2);
  expect(open.mock.calls[0]?.[0]).toMatchObject({ id: tab.id, retainComposer: true, composerAside: true });
  expect(open.mock.calls[1]?.[0]).toMatchObject({ id: 'browse-live-ext-tab-2', composerAside: true });
});

it('lets the person take control of a live frame, then ends control when an extension tab refuses input', async () => {
  const container = document.createElement('div');
  const root = createRoot(container);
  const props = {
    sessionId: 's1',
    openTransientTab: vi.fn(),
    closeTransientTab: vi.fn(),
    opened: { identity: store.identity, tab: store.tab },
  } as unknown as WebPluginSlotProps & { opened: { identity: typeof store.identity; tab: typeof store.tab } };
  await act(async () => root.render(createElement(BrowserLivePanel, props)));
  const q = (id: string) => container.querySelector<HTMLElement>(`[data-testid="${id}"]`);
  expect(container.querySelector('img')?.getAttribute('src')).toBe('data:image/png;base64,AA==');
  await act(async () => q('browser-live-control')!.click());
  expect(q('browser-live-control')!.getAttribute('aria-pressed')).toBe('true');
  await act(async () => q('browser-live-reload')!.click());
  expect(store.interact).toHaveBeenCalledWith('s1', 'tab-1', { kind: 'reload' });
  expect(q('browser-live-control')!.getAttribute('aria-pressed')).toBe('false');
  expect(q('browser-live-footer')!.textContent).toBe('This page runs in your own browser, so it stays view only.');
  await act(async () => root.unmount());
});

it('wires every Browsers panel action to the session, and keeps closes and sleeps off a missing session', async () => {
  const container = document.createElement('div');
  const root = createRoot(container);
  const openTransientTab = vi.fn();
  const openSettings = vi.fn();
  const createTab = vi.fn();
  const writeText = vi.fn(async () => undefined);
  Object.assign(navigator, { clipboard: { writeText } });
  const props = {
    sessionId: 's1',
    openTransientTab,
    openSettings,
    slotData: () => [{ data: { createTab } }],
  } as unknown as WebPluginSlotProps;
  await act(async () => root.render(createElement(BrowsersPanel, props)));
  expect(browsersTab()).toMatchObject({ id: 'browse-browsers', label: 'Browsers' });
  // The captured props of the mocked view, called the way the view calls them.
  const view = () =>
    store.view.current as unknown as Record<string, (...args: unknown[]) => unknown> & {
      identities: { id: string }[];
      loading: boolean;
      error?: string;
      tabNotice: Record<string, string>;
      renderFrame(identity: unknown, tab: unknown): ReactNode;
    };
  expect(view().identities.map((identity) => identity.id)).toEqual(['ext', 'nap']);
  expect(view().loading).toBe(false);
  expect(view().renderFrame({ id: 'nap', state: 'asleep' }, store.tab)).toBeUndefined();
  const frame = document.createElement('div');
  const frameRoot = createRoot(frame);
  await act(async () => frameRoot.render(view().renderFrame({ id: 'ext', state: 'active' }, store.tab)));
  expect(frame.querySelector('img')?.getAttribute('src')).toBe('data:image/png;base64,AA==');
  await act(async () => frameRoot.unmount());
  await act(async () => view().onSnapshot('ext', 'tab-1'));
  expect(store.snapshot).toHaveBeenCalledOnce();
  expect(view().error).toBe('Snapshot failed');
  expect(view().tabNotice).toEqual({});
  await act(async () => {
    view().onOpenSettings();
    view().onWatch('ext', 'tab-1');
    view().onWatch('ext', 'missing');
    view().onCloseTab('ext', 'tab-1');
    view().onCloseBrowser('ext');
    view().onCloseBrowser('nap');
    view().onSleep('ext');
    view().onWake('nap');
    view().onWake('missing');
    view().onToggleWindow('ext', 'headless');
    view().onCopyUrl('https://shop.test/checkout', 'tab-1');
  });
  expect(openSettings).toHaveBeenCalledWith('browser');
  expect(openTransientTab).toHaveBeenCalledOnce();
  expect(openTransientTab.mock.calls[0]?.[0]).toMatchObject({ retainComposer: true, composerAside: true });
  expect(store.close).toHaveBeenCalledWith('s1', { tabIds: ['tab-1'] });
  expect(store.close).toHaveBeenCalledWith('s1', { tabIds: ['tab-1'], identityIds: ['ext'] });
  // An asleep browser has no live tabs to close.
  expect(store.close).toHaveBeenCalledWith('s1', { tabIds: [], identityIds: ['nap'] });
  expect(store.manage).toHaveBeenCalledWith('s1', { method: 'sleep', profileName: 'ext' }, 'Going to sleep');
  expect(store.manage).toHaveBeenCalledWith(
    's1',
    { method: 'relaunch', profileName: 'ext', headless: true, urls: [] },
    'Reopening, pages reload',
  );
  expect(store.manage).toHaveBeenCalledTimes(3);
  expect(writeText).toHaveBeenCalledWith('https://shop.test/checkout');
  expect(view().tabNotice).toEqual({ 'tab-1': 'URL copied' });
  await act(async () => view().onSnapshot('ext', 'tab-1'));
  expect(view().tabNotice).toEqual({ 'tab-1': 'URL copied' });
  await act(async () => view().onSnapshot('ext', 'missing'));
  writeText.mockRejectedValueOnce(new Error('denied'));
  await act(async () => view().onCopyUrl('https://shop.test/checkout', 'tab-2'));
  expect(view().error).toBe('Po could not copy the URL.');
  await act(async () => root.unmount());
});

it('wires BrowserLivePanel live stream subscribe, decode ACK, interact, visibility pause/resume, and cleanup', async () => {
  store.sendEnabled = true;
  const container = document.createElement('div');
  const root = createRoot(container);
  const props = {
    sessionId: 's1',
    openTransientTab: vi.fn(),
    closeTransientTab: vi.fn(),
    opened: { identity: store.identity, tab: store.tab },
  } as unknown as WebPluginSlotProps & { opened: { identity: typeof store.identity; tab: typeof store.tab } };

  await act(async () => root.render(createElement(BrowserLivePanel, props)));
  expect(store.sent[0]).toMatchObject({
    sessionId: 's1',
    payload: { v: 1, action: 'subscribe', pageId: 'tab-1' },
  });
  const viewerId = String(store.sent[0]!.payload.viewerId);
  const listener = store.listeners.get(viewerId);
  expect(listener).toBeTypeOf('function');

  await act(async () => {
    listener!({ v: 1, kind: 'frame', viewerId, pageId: 'tab-1', seq: 7, jpeg: 'AQID' });
  });
  const img = container.querySelector('img');
  expect(img?.getAttribute('src')).toBe('data:image/jpeg;base64,AQID');
  expect(store.frame).not.toHaveBeenCalled();

  await act(async () => {
    img!.dispatchEvent(new Event('load'));
  });
  expect(store.sent).toContainEqual({
    sessionId: 's1',
    payload: { v: 1, action: 'ack', pageId: 'tab-1', viewerId, seq: 7 },
  });

  const q = (id: string) => container.querySelector<HTMLElement>(`[data-testid="${id}"]`);
  await act(async () => q('browser-live-control')!.click());
  await act(async () => q('browser-live-reload')!.click());
  expect(store.sent).toContainEqual({
    sessionId: 's1',
    payload: { v: 1, action: 'interact', pageId: 'tab-1', viewerId },
  });

  Object.defineProperty(document, 'hidden', { configurable: true, value: true });
  await act(async () => {
    document.dispatchEvent(new Event('visibilitychange'));
  });
  expect(store.sent).toContainEqual({
    sessionId: 's1',
    payload: { v: 1, action: 'unsubscribe', pageId: 'tab-1', viewerId },
  });
  expect(store.listeners.size).toBe(0);

  Object.defineProperty(document, 'hidden', { configurable: true, value: false });
  await act(async () => {
    document.dispatchEvent(new Event('visibilitychange'));
  });
  const subscribes = store.sent.filter((entry) => entry.payload.action === 'subscribe');
  expect(subscribes).toHaveLength(2);
  const viewerId2 = String(subscribes[1]!.payload.viewerId);

  await act(async () => root.unmount());
  expect(store.sent).toContainEqual({
    sessionId: 's1',
    payload: { v: 1, action: 'unsubscribe', pageId: 'tab-1', viewerId: viewerId2 },
  });
  expect(store.listeners.size).toBe(0);
});

it('wires BrowsersPanel TabFrame live stream subscribe, decode ACK, and cleanup', async () => {
  store.sendEnabled = true;
  const container = document.createElement('div');
  const root = createRoot(container);
  const props = {
    sessionId: 's1',
    openTransientTab: vi.fn(),
    openSettings: vi.fn(),
    slotData: () => [],
  } as unknown as WebPluginSlotProps;

  await act(async () => root.render(createElement(BrowsersPanel, props)));
  const view = store.view.current as unknown as {
    renderFrame(identity: unknown, tab: unknown): ReactNode;
  };
  const frame = document.createElement('div');
  const frameRoot = createRoot(frame);
  await act(async () => frameRoot.render(view.renderFrame({ id: 'ext', state: 'active' }, store.tab)));

  expect(store.sent[0]).toMatchObject({
    sessionId: 's1',
    payload: { v: 1, action: 'subscribe', pageId: 'tab-1' },
  });
  const viewerId = String(store.sent[0]!.payload.viewerId);
  const listener = store.listeners.get(viewerId);
  await act(async () => {
    listener!({ v: 1, kind: 'frame', viewerId, pageId: 'tab-1', seq: 3, jpeg: 'BAUG' });
  });
  const img = frame.querySelector('img');
  expect(img?.getAttribute('src')).toBe('data:image/jpeg;base64,BAUG');
  expect(store.frame).not.toHaveBeenCalled();

  await act(async () => {
    img!.dispatchEvent(new Event('load'));
  });
  expect(store.sent).toContainEqual({
    sessionId: 's1',
    payload: { v: 1, action: 'ack', pageId: 'tab-1', viewerId, seq: 3 },
  });

  await act(async () => frameRoot.unmount());
  expect(store.sent).toContainEqual({
    sessionId: 's1',
    payload: { v: 1, action: 'unsubscribe', pageId: 'tab-1', viewerId },
  });
  expect(store.listeners.size).toBe(0);
  await act(async () => root.unmount());
});
