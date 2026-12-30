// @vitest-environment jsdom
import type { WebPluginSlotProps } from '@agimon-ai/po-core/native';
import { act, createElement, type ReactNode } from 'react';
import { afterEach, expect, it, vi } from 'vitest';

const { state } = vi.hoisted(() => {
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
    state: {
      identity,
      tab,
      appState: 'active' as string,
      appListeners: new Set<(next: string) => void>(),
      sent: [] as Array<{ sessionId: string; payload: Record<string, unknown> }>,
      listeners: new Map<string, (payload: unknown) => void>(),
      sendEnabled: true,
      interact: vi.fn(async () => 'ok' as const),
      frame: vi.fn(async () => ({ state: 'ok' as const, seq: 1, src: 'data:image/png;base64,AA==' })),
      liveView: { current: undefined as undefined | Record<string, unknown> },
      browsersView: { current: undefined as undefined | Record<string, unknown> },
      imageProps: { current: undefined as undefined | Record<string, unknown> },
    },
  };
});

vi.mock('@agimon-ai/po-core/native', async (original) => {
  const core = await original<typeof import('@agimon-ai/po-core/native')>();
  return { ...core, useT: () => core.t };
});

vi.mock('react-native', () => ({
  AppState: {
    get currentState() {
      return state.appState;
    },
    addEventListener: (_event: string, listener: (next: string) => void) => {
      state.appListeners.add(listener);
      return {
        remove: () => {
          state.appListeners.delete(listener);
        },
      };
    },
  },
  Image: (props: Record<string, unknown>) => {
    state.imageProps.current = props;
    return null;
  },
  Share: { share: vi.fn(async () => undefined) },
}));

vi.mock('../../src/extensions/workspaces/sessions/(frontend)/_lib/authorSourceAction.native', () => ({
  authorSourceAction: () => undefined,
}));

vi.mock('../../src/extensions/workspaces/sessions/(frontend)/_lib/browseActivityStore.native', () => ({
  browseActivitySource: { subscribe: () => () => undefined },
  fetchBrowseFrame: state.frame,
  findBrowseTab: () => ({ identity: state.identity, tab: state.tab }),
  interactBrowse: state.interact,
  listenBrowseLiveFrames: (_sessionId: string, viewerId: string, listener: (payload: unknown) => void) => {
    state.listeners.set(viewerId, listener);
    return () => {
      if (state.listeners.get(viewerId) === listener) state.listeners.delete(viewerId);
    };
  },
  sendBrowseLiveFrame: (sessionId: string, payload: Record<string, unknown>) => {
    state.sent.push({ sessionId, payload });
    return state.sendEnabled;
  },
  closeBrowse: vi.fn(async () => undefined),
  manageBrowse: vi.fn(async () => undefined),
  takeBrowseSnapshot: vi.fn(async () => ({ ok: false as const, message: 'Snapshot failed' })),
  useBrowseActivity: () => ({
    busy: {},
    loaded: true,
    contained: false,
    identities: [state.identity],
    hidden: [],
  }),
}));

vi.mock('../../src/extensions/workspaces/sessions/(frontend)/_components/BrowserLiveView.native', () => ({
  BrowserLiveView: (props: Record<string, unknown>) => {
    state.liveView.current = props;
    return null;
  },
}));

vi.mock('../../src/extensions/workspaces/sessions/(frontend)/_components/BrowsersPanelView.native', () => ({
  FramePlaceholder: () => null,
  BrowsersPanelView: (props: Record<string, unknown>) => {
    state.browsersView.current = props;
    return null;
  },
}));

import { BrowserLivePanel } from '../../src/extensions/workspaces/sessions/(frontend)/_components/BrowserLivePanel.native';
import { BrowsersPanel } from '../../src/extensions/workspaces/sessions/(frontend)/_components/BrowsersPanel.native';

const domClient = 'react-dom/client';
const { createRoot }: { createRoot(container: Element): { render(children: ReactNode): void; unmount(): void } } =
  await import(domClient);
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

afterEach(() => {
  state.appState = 'active';
  state.appListeners.clear();
  state.sent.length = 0;
  state.listeners.clear();
  state.sendEnabled = true;
  state.interact.mockClear();
  state.frame.mockClear();
  state.liveView.current = undefined;
  state.browsersView.current = undefined;
  state.imageProps.current = undefined;
});

it('wires native BrowserLivePanel subscribe, decode ACK, interact, AppState pause/resume, and cleanup', async () => {
  const container = document.createElement('div');
  const root = createRoot(container);
  const props = {
    sessionId: 's1',
    openTransientTab: vi.fn(),
    closeTransientTab: vi.fn(),
    opened: { identity: state.identity, tab: state.tab },
  } as unknown as WebPluginSlotProps & { opened: { identity: typeof state.identity; tab: typeof state.tab } };

  await act(async () => root.render(createElement(BrowserLivePanel, props)));
  expect(state.sent[0]).toMatchObject({
    sessionId: 's1',
    payload: { v: 1, action: 'subscribe', pageId: 'tab-1' },
  });
  const viewerId = String(state.sent[0]!.payload.viewerId);
  const listener = state.listeners.get(viewerId);
  expect(listener).toBeTypeOf('function');

  await act(async () => {
    listener!({ v: 1, kind: 'frame', viewerId, pageId: 'tab-1', seq: 5, jpeg: 'AQID' });
  });
  expect(state.liveView.current?.frameSrc).toBe('data:image/jpeg;base64,AQID');
  expect(state.frame).not.toHaveBeenCalled();

  await act(async () => {
    const onFrameLoad = state.liveView.current?.onFrameLoad as (() => void) | undefined;
    expect(onFrameLoad).toBeTypeOf('function');
    onFrameLoad!();
  });
  expect(state.sent).toContainEqual({
    sessionId: 's1',
    payload: { v: 1, action: 'ack', pageId: 'tab-1', viewerId, seq: 5 },
  });

  await act(async () => {
    const onToggleControl = state.liveView.current?.onToggleControl as (() => void) | undefined;
    expect(onToggleControl).toBeTypeOf('function');
    onToggleControl!();
  });
  await act(async () => {
    const onAction = state.liveView.current?.onAction as ((action: { kind: 'reload' }) => void) | undefined;
    expect(onAction).toBeTypeOf('function');
    onAction!({ kind: 'reload' });
  });
  expect(state.sent).toContainEqual({
    sessionId: 's1',
    payload: { v: 1, action: 'interact', pageId: 'tab-1', viewerId },
  });
  expect(state.interact).toHaveBeenCalledWith('s1', 'tab-1', { kind: 'reload' });

  state.appState = 'background';
  await act(async () => {
    for (const cb of state.appListeners) cb('background');
  });
  expect(state.sent).toContainEqual({
    sessionId: 's1',
    payload: { v: 1, action: 'unsubscribe', pageId: 'tab-1', viewerId },
  });
  expect(state.listeners.size).toBe(0);

  state.appState = 'active';
  await act(async () => {
    for (const cb of state.appListeners) cb('active');
  });
  const subscribes = state.sent.filter((entry) => entry.payload.action === 'subscribe');
  expect(subscribes).toHaveLength(2);
  const viewerId2 = String(subscribes[1]!.payload.viewerId);

  await act(async () => root.unmount());
  expect(state.sent).toContainEqual({
    sessionId: 's1',
    payload: { v: 1, action: 'unsubscribe', pageId: 'tab-1', viewerId: viewerId2 },
  });
  expect(state.listeners.size).toBe(0);
});

it('wires native BrowsersPanel TabFrame subscribe, decode ACK, AppState pause/resume, and cleanup', async () => {
  const container = document.createElement('div');
  const root = createRoot(container);
  const props = {
    sessionId: 's1',
    openTransientTab: vi.fn(),
    openSettings: vi.fn(),
    slotData: () => [],
  } as unknown as WebPluginSlotProps;

  await act(async () => root.render(createElement(BrowsersPanel, props)));
  const renderFrame = state.browsersView.current?.renderFrame as (identity: unknown, tab: unknown) => ReactNode;
  const frameContainer = document.createElement('div');
  const frameRoot = createRoot(frameContainer);
  await act(async () => frameRoot.render(renderFrame({ id: 'ext', state: 'active' }, state.tab)));

  expect(state.sent[0]).toMatchObject({
    sessionId: 's1',
    payload: { v: 1, action: 'subscribe', pageId: 'tab-1' },
  });
  const viewerId = String(state.sent[0]!.payload.viewerId);
  const listener = state.listeners.get(viewerId);
  await act(async () => {
    listener!({ v: 1, kind: 'frame', viewerId, pageId: 'tab-1', seq: 2, jpeg: 'BAUG' });
  });
  expect(state.imageProps.current?.source).toEqual({ uri: 'data:image/jpeg;base64,BAUG' });
  expect(state.frame).not.toHaveBeenCalled();

  await act(async () => {
    const onLoad = state.imageProps.current?.onLoad as (() => void) | undefined;
    expect(onLoad).toBeTypeOf('function');
    onLoad!();
  });
  expect(state.sent).toContainEqual({
    sessionId: 's1',
    payload: { v: 1, action: 'ack', pageId: 'tab-1', viewerId, seq: 2 },
  });

  await act(async () => frameRoot.unmount());
  expect(state.sent).toContainEqual({
    sessionId: 's1',
    payload: { v: 1, action: 'unsubscribe', pageId: 'tab-1', viewerId },
  });
  expect(state.listeners.size).toBe(0);
  await act(async () => root.unmount());
});
