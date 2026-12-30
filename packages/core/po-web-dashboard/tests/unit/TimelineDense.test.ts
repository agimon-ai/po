// @vitest-environment jsdom
import { Store } from '@tanstack/store';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { SessionTranscriptView } from '../../src/web/features/session/SessionTranscriptView';
import { ThreadView } from '../../src/web/features/session/ThreadView';
import { Transcript } from '../../src/web/features/session/Timeline';
import { initialSessionState, type SessionState } from '../../src/web/lib/sessionModel';
import { applySessionsSnapshot, resetSessions } from '../../src/web/stores/sessionsStore';
import {
  clearPagedOlderHistory,
  dropSessionStore,
  historyStore,
  sessionStoreFor,
  setPagedHistory,
  setPagedOlderHistory,
  setSessionStreamed,
} from '../../src/web/stores/sessionStore';
import { threadStoreKey } from '../../src/web/stores/threadStore';

const history = vi.hoisted(() => ({ older: vi.fn(() => true), latest: vi.fn(() => false), retry: vi.fn(() => true) }));
vi.mock('../../src/web/stores/sessionStore', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/web/stores/sessionStore')>()),
  requestOlderHistory: history.older,
  requestLatestHistory: history.latest,
  retryHistory: history.retry,
}));
vi.mock('../../src/web/features/session/MessageMarkdown', () => ({
  MessageMarkdown: ({ text }: { text: string }) => createElement('span', null, text),
}));
vi.mock('../../src/web/features/session/MentionPreviews', () => ({
  MentionPreviews: () => null,
}));
// jsdom lays nothing out, so the real virtualizer draws no rows; this one draws them all.
vi.mock('@tanstack/react-virtual', () => ({
  useVirtualizer: ({ count, getItemKey }: { count: number; getItemKey: (index: number) => string }) => ({
    getVirtualItems: () =>
      Array.from({ length: count }, (_, index) => ({
        index,
        key: getItemKey(index),
        start: index * 80,
        end: index * 80 + 80,
      })),
    getTotalSize: () => count * 80,
    getOffsetForIndex: (index: number) => [index * 80],
    measureElement: () => undefined,
    takeSnapshot: () => [],
    measure: () => undefined,
  }),
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  history.older.mockClear();
  history.retry.mockClear();
  history.latest.mockReset();
  history.latest.mockReturnValue(false);
});

async function render(props: { compact?: boolean; dense?: boolean }): Promise<HTMLElement> {
  const container = document.createElement('div');
  root = createRoot(container);
  const store = new Store({
    ...initialSessionState,
    hasNewerHistory: true,
    entries: [
      { kind: 'user' as const, id: 'u1', text: 'question' },
      { kind: 'assistant' as const, id: 'a1', text: 'answer', thinking: '', streaming: false, timestamp: 1 },
    ],
  });
  await act(async () =>
    root?.render(createElement(Transcript, { store, sessionId: 'session-1', empty: createElement('div'), ...props })),
  );
  return container;
}

describe('a dense transcript', () => {
  it('takes compact spacing but keeps paging and the jump button', async () => {
    const dense = await render({ dense: true });
    const scroller = dense.querySelector<HTMLElement>('[data-testid="timeline"]')!;
    expect(scroller.className).toContain('px-2.5 py-2');
    expect(dense.textContent).toContain('Viewing earlier history · Jump to latest');
    await act(async () => scroller.dispatchEvent(new Event('scroll')));
    expect(history.older).toHaveBeenCalledWith('session-1');
  });

  it('differs from a compact fold, which pages nothing and has no jump button', async () => {
    const compact = await render({ compact: true });
    expect(compact.textContent).not.toContain('New activity below');
    await act(async () => compact.querySelector('[data-testid="timeline"]')!.dispatchEvent(new Event('scroll')));
    expect(history.older).not.toHaveBeenCalled();
  });

  it('never scrolls sideways when dense', async () => {
    const dense = await render({ dense: true });
    expect(dense.querySelector('[data-testid="timeline"]')?.className).toContain('overflow-x-hidden');
  });

  it('puts both speakers above their words so the words take the whole column', async () => {
    const dense = await render({ dense: true });
    expect(dense.querySelector('[data-testid="entry-user"]')?.className).toContain('flex-col');
    expect(dense.querySelector('[data-testid="entry-assistant"]')?.className).toContain('flex-col');
    const wide = await render({});
    expect(wide.querySelector('[data-testid="entry-assistant"]')?.className).not.toContain('flex-col');
  });
});

describe('transcript views before their history is read', () => {
  afterEach(resetSessions);
  it('shows loading rows for a session transcript until its first page lands, then the empty state', () => {
    const sessionId = 'transcript-loading';
    applySessionsSnapshot({ sessions: [{ id: sessionId, attach: 'attached' }] });
    const view = () => renderToStaticMarkup(createElement(SessionTranscriptView, { sessionId, watch: () => () => {} }));
    try {
      const loading = view();
      expect(loading).toContain('data-testid="session-transcript-loading"');
      expect(loading).toContain('role="status"');
      expect(loading).not.toContain('no messages yet');
      setSessionStreamed(sessionId, true);
      const empty = view();
      expect(empty).toContain('data-testid="session-transcript-empty"');
      expect(empty).not.toContain('session-transcript-loading');
    } finally {
      setSessionStreamed(sessionId, false);
      dropSessionStore(sessionId);
    }
  });

  it('shows loading rows for a thread until its first page lands, then the empty state', () => {
    applySessionsSnapshot({ sessions: [{ id: 'session-1', attach: 'attached' }] });
    const key = threadStoreKey('session-1', 'thread-loading');
    const view = () =>
      renderToStaticMarkup(createElement(ThreadView, { sessionId: 'session-1', threadId: 'thread-loading' }));
    try {
      const loading = view();
      expect(loading).toContain('data-testid="thread-loading"');
      expect(loading).not.toContain('no messages yet');
      setSessionStreamed(key, true);
      const empty = view();
      expect(empty).toContain('data-testid="thread-empty"');
      expect(empty).not.toContain('thread-loading');
    } finally {
      setSessionStreamed(key, false);
      dropSessionStore(key);
    }
  });
});
describe('older history paging and anchor resilience', () => {
  afterEach(() => {
    clearPagedOlderHistory('session-older');
  });

  it('renders Load earlier and triggers older history on click and upward wheel even when non-overflowing', async () => {
    setPagedOlderHistory('session-older', { hasMore: true, loading: false });
    const container = document.createElement('div');
    root = createRoot(container);
    const store = new Store({
      ...initialSessionState,
      entries: [{ kind: 'user' as const, id: 'u1', text: 'short' }],
    });
    await act(async () =>
      root?.render(
        createElement(Transcript, { store, sessionId: 'session-older', empty: createElement('div', null, 'empty') }),
      ),
    );
    const button = container.querySelector<HTMLButtonElement>('[data-testid="timeline-load-earlier"]');
    expect(button).not.toBeNull();
    expect(button?.disabled).toBe(false);
    await act(async () => button!.click());
    expect(history.older).toHaveBeenCalledWith('session-older');
    history.older.mockClear();

    const scroller = container.querySelector<HTMLElement>('[data-testid="timeline"]')!;
    await act(async () => scroller.dispatchEvent(new WheelEvent('wheel', { deltaY: -40, deltaX: 0, bubbles: true })));
    expect(history.older).toHaveBeenCalledWith('session-older');

    // Loading keeps the same button, marked unavailable, so keyboard focus is not dropped.
    await act(async () => setPagedOlderHistory('session-older', { hasMore: true, loading: true }));
    const loading = container.querySelector<HTMLButtonElement>('[data-testid="timeline-load-earlier"]');
    expect(loading?.getAttribute('aria-disabled')).toBe('true');
    expect(loading?.textContent).toContain('Loading earlier messages');
  });

  it('shows Load earlier instead of empty state when visible entries are empty but older history exists', async () => {
    setPagedOlderHistory('session-older', { hasMore: true, loading: false });
    const container = document.createElement('div');
    root = createRoot(container);
    const store = new Store({ ...initialSessionState, entries: [] });
    await act(async () =>
      root?.render(
        createElement(Transcript, { store, sessionId: 'session-older', empty: createElement('div', null, 'EMPTY') }),
      ),
    );
    expect(container.textContent).not.toContain('EMPTY');
    const button = container.querySelector<HTMLButtonElement>('[data-testid="timeline-load-earlier"]');
    expect(button).not.toBeNull();
    await act(async () => button!.click());
    expect(history.older).toHaveBeenCalledWith('session-older');
  });

  it('indents tool rows by the template avatar indent, and not at all when dense', async () => {
    const tool = {
      kind: 'tool' as const,
      id: 'grid-tool',
      toolCallId: 'grid-tool',
      name: 'bash',
      args: {},
      argSummary: '',
      result: null,
      output: '',
      isError: false,
      running: false,
    };
    const rowClass = async (dense: boolean) => {
      const container = document.createElement('div');
      const local = createRoot(container);
      const store = new Store<SessionState>({ ...initialSessionState, entries: [tool] });
      await act(async () =>
        local.render(
          createElement(Transcript, { store, sessionId: 'session-grid', empty: createElement('div'), dense }),
        ),
      );
      const row = container.querySelector('[data-testid="entry-tool-row"]')?.className ?? '';
      const scroller = container.querySelector('[data-testid="timeline"]')?.className ?? '';
      act(() => local.unmount());
      return { row, scroller };
    };
    const main = await rowClass(false);
    expect(main.row).toContain('sm:pl-[var(--po-avatar-indent,3rem)]');
    expect(main.row).not.toContain('sm:pl-12');
    expect(main.scroller).toContain('@container');
    const dense = await rowClass(true);
    expect(dense.row).toContain('pl-0');
    expect(dense.row).not.toContain('--po-avatar-indent');
  });

  it('restores the reader position when a hidden (frozen) transcript is shown again', async () => {
    setPagedOlderHistory('session-frozen', { hasMore: false, loading: false });
    const observers: Array<() => void> = [];
    const original = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class {
      constructor(callback: () => void) {
        observers.push(callback);
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
    try {
      const container = document.createElement('div');
      root = createRoot(container);
      const store = new Store<SessionState>({
        ...initialSessionState,
        entries: Array.from({ length: 30 }, (_, index) => ({ kind: 'user' as const, id: 'u' + index, text: 'line' })),
      });
      await act(async () =>
        root?.render(createElement(Transcript, { store, sessionId: 'session-frozen', empty: createElement('div') })),
      );
      const scroller = container.querySelector<HTMLElement>('[data-testid="timeline"]')!;
      let clientHeight = 400;
      Object.defineProperty(scroller, 'clientHeight', { configurable: true, get: () => clientHeight });
      Object.defineProperty(scroller, 'scrollHeight', { configurable: true, get: () => 2400 });
      const fire = () => act(() => observers.forEach((callback) => callback()));
      fire();
      scroller.scrollTop = 600;
      await act(async () => scroller.dispatchEvent(new Event('scroll')));
      // Frozen: the body is display:none, so it measures 0 and the browser drops its scroll offset.
      clientHeight = 0;
      fire();
      scroller.scrollTop = 0;
      clientHeight = 400;
      fire();
      expect(scroller.scrollTop).toBe(600);
    } finally {
      globalThis.ResizeObserver = original;
      clearPagedOlderHistory('session-frozen');
    }
  });

  it('restores prepend scroll position via entryId when a tool group re-keys on prepend', async () => {
    setPagedOlderHistory('session-older', { hasMore: true, loading: false });
    const container = document.createElement('div');
    root = createRoot(container);
    const makeTool = (id: string) => ({
      kind: 'tool' as const,
      id,
      toolCallId: id,
      name: 'bash',
      args: {},
      argSummary: '',
      result: null,
      output: '',
      isError: false,
      running: false,
    });
    const store = new Store<SessionState>({
      ...initialSessionState,
      entries: [makeTool('t2'), makeTool('t3')],
    });
    await act(async () =>
      root?.render(createElement(Transcript, { store, sessionId: 'session-older', empty: createElement('div') })),
    );
    const scroller = container.querySelector<HTMLElement>('[data-testid="timeline"]')!;
    scroller.scrollTop = 10;
    await act(async () => scroller.dispatchEvent(new Event('scroll')));
    expect(history.older).toHaveBeenCalledWith('session-older');

    // Prepend user message + same-tool t1, which re-keys group-t2 into group-t1 at index 1.
    await act(async () => {
      store.setState((state) => ({
        ...state,
        entries: [{ kind: 'user' as const, id: 'u0', text: 'earlier' }, makeTool('t1'), ...state.entries],
      }));
    });
    // Index 1 starts at 80 + preserved offset 10 = 90.
    expect(scroller.scrollTop).toBe(90);
  });

  it('isolates saved scroll positions between main and dense views of the same store', async () => {
    const store = new Store({
      ...initialSessionState,
      entries: [
        { kind: 'user' as const, id: 'u1', text: 'one' },
        { kind: 'assistant' as const, id: 'a1', text: 'two', thinking: '', streaming: false, timestamp: 1 },
      ],
    });
    const mainContainer = document.createElement('div');
    const mainRoot = createRoot(mainContainer);
    await act(async () =>
      mainRoot.render(createElement(Transcript, { store, sessionId: 'session-1', empty: createElement('div') })),
    );
    const mainScroller = mainContainer.querySelector<HTMLElement>('[data-testid="timeline"]')!;
    Object.defineProperty(mainScroller, 'scrollHeight', { value: 1000, configurable: true });
    Object.defineProperty(mainScroller, 'clientHeight', { value: 300, configurable: true });
    mainScroller.scrollTop = 250;
    await act(async () => mainScroller.dispatchEvent(new Event('scroll')));

    const denseContainer = document.createElement('div');
    const denseRoot = createRoot(denseContainer);
    await act(async () =>
      denseRoot.render(
        createElement(Transcript, { store, sessionId: 'session-1', dense: true, empty: createElement('div') }),
      ),
    );
    const denseScroller = denseContainer.querySelector<HTMLElement>('[data-testid="timeline"]')!;
    // Dense view must NOT inherit main view's saved 250px scrollTop.
    expect(denseScroller.scrollTop).not.toBe(250);

    await act(async () => {
      mainRoot.unmount();
      denseRoot.unmount();
    });
  });

  it('ignores delayed programmatic scroll events after geometry growth without paging or losing follow', async () => {
    setPagedOlderHistory('session-race', { hasMore: true, loading: false });
    const store = new Store<SessionState>({
      ...initialSessionState,
      entries: [
        { kind: 'user' as const, id: 'u1', text: 'one' },
        { kind: 'assistant' as const, id: 'a1', text: 'two', thinking: '', streaming: false, timestamp: 1 },
      ],
    });
    const container = document.createElement('div');
    root = createRoot(container);
    await act(async () =>
      root?.render(createElement(Transcript, { store, sessionId: 'session-race', empty: createElement('div') })),
    );
    const scroller = container.querySelector<HTMLElement>('[data-testid="timeline"]')!;
    let scrollHeight = 500;
    Object.defineProperty(scroller, 'scrollHeight', { get: () => scrollHeight, configurable: true });
    Object.defineProperty(scroller, 'clientHeight', { value: 300, configurable: true });

    // Programmatic follow writes scrollTop = 200 (<= PAGE_BACK_THRESHOLD_PX).
    await act(async () => {
      store.setState((state) => ({
        ...state,
        entries: [...state.entries, { kind: 'user' as const, id: 'u2', text: 'three' }],
      }));
    });
    expect(scroller.scrollTop).toBe(200);

    // Geometry grows by >200px before the async scroll event from scrollTop = 200 fires.
    scrollHeight = 1200;
    // The window was shorter than a viewport plus the page-back margin, so it filled itself once; only the scroll matters here.
    history.older.mockClear();
    await act(async () => scroller.dispatchEvent(new Event('scroll')));
    expect(history.older).not.toHaveBeenCalled();

    // Still following: the next entry pins to the new bottom without showing the jump pill.
    scrollHeight = 1400;
    await act(async () => {
      store.setState((state) => ({
        ...state,
        entries: [...state.entries, { kind: 'user' as const, id: 'u3', text: 'four' }],
      }));
    });
    expect(scroller.scrollTop).toBe(1100);
    expect(container.querySelector('[data-testid="timeline-jump"]')).toBeNull();

    // Unmount and remount: scrollCache kept null (live tail), not 200.
    await act(async () => root?.unmount());
    root = createRoot(container);
    await act(async () =>
      root?.render(createElement(Transcript, { store, sessionId: 'session-race', empty: createElement('div') })),
    );
    const remounted = container.querySelector<HTMLElement>('[data-testid="timeline"]')!;
    expect(remounted.scrollTop).toBe(0);
    clearPagedOlderHistory('session-race');
  });

  it('keeps user scroll away unpinned on measurement growth and does not save null at bottom of older history', async () => {
    const store = new Store<SessionState>({
      ...initialSessionState,
      entries: [
        { kind: 'user' as const, id: 'u1', text: 'one' },
        { kind: 'assistant' as const, id: 'a1', text: 'two', thinking: '', streaming: false, timestamp: 1 },
      ],
    });
    const container = document.createElement('div');
    root = createRoot(container);
    await act(async () =>
      root?.render(createElement(Transcript, { store, sessionId: 'session-user', empty: createElement('div') })),
    );
    const scroller = container.querySelector<HTMLElement>('[data-testid="timeline"]')!;
    let scrollHeight = 1000;
    Object.defineProperty(scroller, 'scrollHeight', { get: () => scrollHeight, configurable: true });
    Object.defineProperty(scroller, 'clientHeight', { value: 300, configurable: true });

    // Genuine user scroll away from the bottom.
    scroller.scrollTop = 250;
    await act(async () => scroller.dispatchEvent(new Event('scroll')));

    // Measurement growth without new entries must not re-pin an unfollowed reader.
    scrollHeight = 1300;
    await act(async () =>
      root?.render(
        createElement(Transcript, {
          store,
          sessionId: 'session-user',
          showThinking: true,
          empty: createElement('div'),
        }),
      ),
    );
    expect(scroller.scrollTop).toBe(250);

    // Scrolling to the bottom while hasNewerHistory is true must persist the numeric offset, not null.
    await act(async () => {
      store.setState((state) => ({ ...state, hasNewerHistory: true }));
    });
    scroller.scrollTop = 1000;
    await act(async () => scroller.dispatchEvent(new Event('scroll')));

    await act(async () => root?.unmount());
    root = createRoot(container);
    await act(async () =>
      root?.render(createElement(Transcript, { store, sessionId: 'session-user', empty: createElement('div') })),
    );
    const remounted = container.querySelector<HTMLElement>('[data-testid="timeline"]')!;
    expect(remounted.scrollTop).toBe(1000);
  });

  it('keeps following on downward/horizontal wheel, isolates limited views, and clears stale anchor on jumpToLatest', async () => {
    setPagedOlderHistory('session-wheel', { hasMore: true, loading: false });
    const store = new Store<SessionState>({
      ...initialSessionState,
      entries: [
        { kind: 'user' as const, id: 'u1', text: 'one' },
        { kind: 'assistant' as const, id: 'a1', text: 'two', thinking: '', streaming: false, timestamp: 1 },
      ],
    });
    const container = document.createElement('div');
    root = createRoot(container);
    await act(async () =>
      root?.render(createElement(Transcript, { store, sessionId: 'session-wheel', empty: createElement('div') })),
    );
    const scroller = container.querySelector<HTMLElement>('[data-testid="timeline"]')!;
    let scrollHeight = 1000;
    Object.defineProperty(scroller, 'scrollHeight', { get: () => scrollHeight, configurable: true });
    Object.defineProperty(scroller, 'clientHeight', { value: 300, configurable: true });

    await act(async () => {
      store.setState((state) => ({
        ...state,
        entries: [...state.entries, { kind: 'user' as const, id: 'u2', text: 'three' }],
      }));
    });
    expect(scroller.scrollTop).toBe(700);

    // Horizontal and downward wheel inputs do not unfollow.
    await act(async () => {
      scroller.dispatchEvent(new WheelEvent('wheel', { deltaX: 60, deltaY: 0, bubbles: true }));
      scroller.dispatchEvent(new WheelEvent('wheel', { deltaX: 0, deltaY: 80, bubbles: true }));
    });
    scrollHeight = 1400;
    await act(async () => {
      store.setState((state) => ({
        ...state,
        entries: [...state.entries, { kind: 'user' as const, id: 'u3', text: 'four' }],
      }));
    });
    expect(scroller.scrollTop).toBe(1100);
    expect(container.querySelector('[data-testid="timeline-jump"]')).toBeNull();

    // Upward wheel unfollows.
    await act(async () => {
      scroller.dispatchEvent(new WheelEvent('wheel', { deltaX: 0, deltaY: -40, bubbles: true }));
    });
    scrollHeight = 1800;
    await act(async () => {
      store.setState((state) => ({
        ...state,
        entries: [...state.entries, { kind: 'user' as const, id: 'u4', text: 'five' }],
      }));
    });
    expect(scroller.scrollTop).toBe(1100);
    expect(container.querySelector('[data-testid="timeline-jump"]')).not.toBeNull();

    // Limited non-compact views must not overwrite the full transcript's saved scroll offset.
    scroller.scrollTop = 250;
    await act(async () => scroller.dispatchEvent(new Event('scroll')));
    const limitedContainer = document.createElement('div');
    const limitedRoot = createRoot(limitedContainer);
    await act(async () =>
      limitedRoot.render(
        createElement(Transcript, { store, sessionId: 'session-wheel', limit: 2, empty: createElement('div') }),
      ),
    );
    const limitedScroller = limitedContainer.querySelector<HTMLElement>('[data-testid="timeline"]')!;
    limitedScroller.scrollTop = 50;
    await act(async () => limitedScroller.dispatchEvent(new Event('scroll')));
    await act(async () => limitedRoot.unmount());

    // jumpToLatest clears any stale paging anchor so the latest-page response follows to the bottom.
    await act(async () => {
      store.setState((state) => ({ ...state, hasNewerHistory: true }));
    });
    scroller.scrollTop = 10;
    await act(async () => scroller.dispatchEvent(new Event('scroll')));
    expect(history.older).toHaveBeenCalledWith('session-wheel');

    history.latest.mockReturnValueOnce(true);
    const jumpButton = container.querySelector<HTMLButtonElement>('[data-testid="timeline-jump"]')!;
    await act(async () => jumpButton.click());
    expect(history.latest).toHaveBeenCalledWith('session-wheel');

    scrollHeight = 1200;
    await act(async () => {
      store.setState((state) => ({
        ...state,
        hasNewerHistory: false,
        entries: [
          { kind: 'user' as const, id: 'u99', text: 'latest question' },
          {
            kind: 'assistant' as const,
            id: 'a99',
            text: 'latest answer',
            thinking: '',
            streaming: false,
            timestamp: 2,
          },
        ],
      }));
    });
    expect(scroller.scrollTop).toBe(900);

    // Remounting the full transcript restores the saved null (live bottom), not the limited view's 50.
    await act(async () => root?.unmount());
    root = createRoot(container);
    await act(async () =>
      root?.render(createElement(Transcript, { store, sessionId: 'session-wheel', empty: createElement('div') })),
    );
    expect(container.querySelector<HTMLElement>('[data-testid="timeline"]')!.scrollTop).toBe(0);
    clearPagedOlderHistory('session-wheel');
  });

  it('re-restores saved scroll without showing New activity below when fresh streamed page replaces retained entries', async () => {
    const sessionId = 'session-streamed-return';
    const store = new Store<SessionState>({
      ...initialSessionState,
      entries: [
        { kind: 'user' as const, id: 'u1', text: 'one' },
        { kind: 'assistant' as const, id: 'a1', text: 'two', thinking: '', streaming: false, timestamp: 1 },
      ],
    });
    const container = document.createElement('div');
    root = createRoot(container);
    setSessionStreamed(sessionId, true);
    try {
      await act(async () => root?.render(createElement(Transcript, { store, sessionId, empty: createElement('div') })));
      const first = container.querySelector<HTMLElement>('[data-testid="timeline"]')!;
      Object.defineProperty(first, 'scrollHeight', { value: 1200, configurable: true });
      Object.defineProperty(first, 'clientHeight', { value: 300, configurable: true });
      first.scrollTop = 260;
      await act(async () => first.dispatchEvent(new Event('scroll')));

      // Leave session: unmount and clear streamed readiness while store retains entries.
      await act(async () => root?.unmount());
      setSessionStreamed(sessionId, false);

      // Return to session: mounts with retained entries before fresh page lands.
      root = createRoot(container);
      await act(async () => root?.render(createElement(Transcript, { store, sessionId, empty: createElement('div') })));
      const returned = container.querySelector<HTMLElement>('[data-testid="timeline"]')!;
      Object.defineProperty(returned, 'scrollHeight', { value: 1200, configurable: true });
      Object.defineProperty(returned, 'clientHeight', { value: 300, configurable: true });

      // Fresh page rebuilds entries and marks session streamed; saved mid-transcript offset is kept with no unread pill.
      await act(async () => {
        store.setState((state) => ({
          ...state,
          entries: [
            { kind: 'user' as const, id: 'u1', text: 'one' },
            { kind: 'assistant' as const, id: 'a1', text: 'two', thinking: '', streaming: false, timestamp: 1 },
          ],
        }));
        setSessionStreamed(sessionId, true);
      });
      expect(returned.scrollTop).toBe(260);
      expect(container.querySelector('[data-testid="timeline-jump"]')).toBeNull();
    } finally {
      setSessionStreamed(sessionId, false);
    }
  });
});

describe('history edges and inner-row anchoring', () => {
  const user = (id: string, extra: Record<string, unknown> = {}) => ({ kind: 'user' as const, id, text: id, ...extra });
  const mount = async (sessionId: string, entries: SessionState['entries']) => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    const store = new Store<SessionState>({ ...initialSessionState, entries });
    await act(async () =>
      root?.render(createElement(Transcript, { store, sessionId, empty: createElement('div', null, 'EMPTY') })),
    );
    return { container, store, scroller: () => container.querySelector<HTMLElement>('[data-testid="timeline"]')! };
  };
  const withGeometry = (geometry: { clientHeight: number; scrollHeight: () => number }) => {
    Object.defineProperty(HTMLDivElement.prototype, 'clientHeight', {
      get: () => geometry.clientHeight,
      configurable: true,
    });
    Object.defineProperty(HTMLDivElement.prototype, 'scrollHeight', { get: geometry.scrollHeight, configurable: true });
    return () => {
      delete (HTMLDivElement.prototype as { clientHeight?: number }).clientHeight;
      delete (HTMLDivElement.prototype as { scrollHeight?: number }).scrollHeight;
    };
  };

  it('restores the first visible inner row to the exact pixel after a prepend', async () => {
    setPagedOlderHistory('anchor-inner', { hasMore: true, loading: false });
    // Each anchored row is 30px tall in document order; the virtualizer's 80px units would land elsewhere.
    const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: HTMLElement,
    ) {
      const scroller = this.closest<HTMLElement>('[data-testid="timeline"]');
      if (this.dataset.testid === 'timeline') return { top: 0, bottom: 400, height: 400 } as DOMRect;
      if (!scroller || this.dataset.anchorKey === undefined) return { top: 0, bottom: 0, height: 0 } as DOMRect;
      const ordinal = [...scroller.querySelectorAll('[data-anchor-key]')].indexOf(this);
      const top = ordinal * 30 - scroller.scrollTop;
      return { top, bottom: top + 30, height: 30 } as DOMRect;
    });
    try {
      const { store, scroller } = await mount('anchor-inner', [user('u1'), user('u2'), user('u3')]);
      scroller().scrollTop = 10;
      await act(async () => scroller().dispatchEvent(new Event('scroll')));
      expect(history.older).toHaveBeenCalledWith('anchor-inner');
      await act(async () =>
        store.setState((state) => ({ ...state, entries: [user('u0'), user('u0b'), ...state.entries] })),
      );
      expect(scroller().scrollTop).toBe(70);
      const anchored = scroller().querySelector<HTMLElement>('[data-anchor-key="u1"]')!;
      expect(anchored.getBoundingClientRect().top).toBe(-10);
    } finally {
      rect.mockRestore();
      clearPagedOlderHistory('anchor-inner');
    }
  });

  it('keeps the prepend anchor across successive scroll events before React re-renders with loading state', async () => {
    setPagedOlderHistory('anchor-successive-scroll', { hasMore: true, loading: false });
    history.older.mockImplementationOnce(() => {
      setPagedOlderHistory('anchor-successive-scroll', { hasMore: true, loading: true });
      return true;
    });
    const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: HTMLElement,
    ) {
      const scroller = this.closest<HTMLElement>('[data-testid="timeline"]');
      if (this.dataset.testid === 'timeline') return { top: 0, bottom: 400, height: 400 } as DOMRect;
      if (!scroller || this.dataset.anchorKey === undefined) return { top: 0, bottom: 0, height: 0 } as DOMRect;
      const ordinal = [...scroller.querySelectorAll('[data-anchor-key]')].indexOf(this);
      const top = ordinal * 30 - scroller.scrollTop;
      return { top, bottom: top + 30, height: 30 } as DOMRect;
    });
    try {
      const { store, scroller } = await mount('anchor-successive-scroll', [user('u1'), user('u2'), user('u3')]);
      scroller().scrollTop = 10;
      await act(async () => {
        // Two scroll events in the same turn run with the stale loadingOlderHistory closure value (false).
        scroller().dispatchEvent(new Event('scroll'));
        scroller().dispatchEvent(new Event('scroll'));
      });
      expect(history.older).toHaveBeenCalledTimes(1);
      expect(history.older).toHaveBeenCalledWith('anchor-successive-scroll');
      await act(async () => {
        store.setState((state) => ({ ...state, entries: [user('u0'), user('u0b'), ...state.entries] }));
        setPagedOlderHistory('anchor-successive-scroll', { hasMore: true, loading: false });
      });
      expect(scroller().scrollTop).toBe(70);
      const anchored = scroller().querySelector<HTMLElement>('[data-anchor-key="u1"]')!;
      expect(anchored.getBoundingClientRect().top).toBe(-10);
    } finally {
      rect.mockRestore();
      clearPagedOlderHistory('anchor-successive-scroll');
    }
  });

  it('fills a short viewport on its own, at most four pages per load cycle', async () => {
    setPagedOlderHistory('auto-fill', { hasMore: true, loading: false });
    const restore = withGeometry({ clientHeight: 600, scrollHeight: () => 300 });
    try {
      await mount('auto-fill', [user('u1')]);
      for (let cycle = 0; cycle < 6; cycle++) {
        await act(async () => setPagedOlderHistory('auto-fill', { hasMore: true, loading: true }));
        await act(async () => setPagedOlderHistory('auto-fill', { hasMore: true, loading: false }));
      }
      expect(history.older).toHaveBeenCalledTimes(4);
    } finally {
      restore();
      clearPagedOlderHistory('auto-fill');
    }
  });

  it('re-arms the top edge when a prepend added less than a viewport', async () => {
    setPagedOlderHistory('rearm', { hasMore: true, loading: false });
    let height = 2000;
    const restore = withGeometry({ clientHeight: 600, scrollHeight: () => height });
    try {
      const { store, scroller } = await mount('rearm', [user('u1'), user('u2')]);
      scroller().scrollTop = 10;
      await act(async () => scroller().dispatchEvent(new Event('scroll')));
      expect(history.older).toHaveBeenCalledTimes(1);
      height = 2100;
      await act(async () => store.setState((state) => ({ ...state, entries: [user('u0'), ...state.entries] })));
      // A small downward move still near the top pages again, because the short prepend left the edge armed.
      scroller().scrollTop = scroller().scrollTop + 5;
      await act(async () => scroller().dispatchEvent(new Event('scroll')));
      expect(history.older).toHaveBeenCalledTimes(2);
    } finally {
      restore();
      clearPagedOlderHistory('rearm');
    }
  });

  it('keeps keyboard focus on the edge button while its page loads', async () => {
    setPagedOlderHistory('focus-edge', { hasMore: true, loading: false });
    try {
      const { container } = await mount('focus-edge', [user('u1')]);
      const button = container.querySelector<HTMLButtonElement>('[data-testid="timeline-load-earlier"]')!;
      button.focus();
      await act(async () => button.click());
      await act(async () => setPagedOlderHistory('focus-edge', { hasMore: true, loading: true }));
      expect(container.querySelector('[data-testid="timeline-history-older"]')?.getAttribute('aria-live')).toBe(
        'polite',
      );
      expect(document.activeElement).toBe(button);
      await act(async () => setPagedOlderHistory('focus-edge', { hasMore: true, loading: false }));
      expect(document.activeElement).toBe(button);
    } finally {
      clearPagedOlderHistory('focus-edge');
    }
  });

  it('offers Try again on a failed edge and retries an offline edge on reconnect', async () => {
    const edge = { hasMore: true, loading: false, error: 'boom', offline: false };
    setPagedHistory('edge-error', { older: edge, canPage: true });
    try {
      const { container } = await mount('edge-error', [user('u1')]);
      expect(container.querySelector('[data-testid="timeline-history-error"]')?.textContent).toContain(
        'Could not load earlier messages',
      );
      const retry = container.querySelector<HTMLButtonElement>('[data-testid="timeline-load-earlier"]')!;
      expect(retry.textContent).toContain('Try again');
      await act(async () => retry.click());
      expect(history.retry).toHaveBeenCalledWith('edge-error', 'older');

      await act(async () => setPagedHistory('edge-error', { older: { ...edge, offline: true }, canPage: true }));
      expect(container.querySelector('[data-testid="timeline-history-offline"]')?.textContent).toContain(
        'Offline. Earlier messages will load when reconnected.',
      );
      history.retry.mockClear();
      await act(async () => window.dispatchEvent(new Event('online')));
      expect(history.retry).toHaveBeenCalledWith('edge-error', 'older');
    } finally {
      clearPagedOlderHistory('edge-error');
    }
  });

  it('marks the start of the conversation, or that it started earlier', async () => {
    const done = { hasMore: false, loading: false, error: null, offline: false };
    setPagedHistory('edge-start', { older: done, canPage: true });
    try {
      const { container } = await mount('edge-start', [user('u1')]);
      expect(container.querySelector('[data-testid="timeline-history-start"]')?.textContent).toBe(
        'Start of conversation',
      );
      await act(async () => setPagedHistory('edge-start', { older: done, canPage: true, turnHeadMissing: true }));
      expect(container.querySelector('[data-testid="timeline-history-start"]')?.textContent).toBe('Started earlier');
    } finally {
      clearPagedOlderHistory('edge-start');
    }
  });

  it('adds anchor keys beside unchanged feedback navigation ids, and pages from an empty window on scroll', async () => {
    const tool = {
      kind: 'tool' as const,
      id: 't1',
      toolCallId: 't1',
      name: 'bash',
      args: {},
      argSummary: '',
      result: null,
      output: '',
      isError: false,
      running: false,
    };
    const { container } = await mount('anchor-keys', [user('u1', { sourceEntryId: 'src-u1' }), tool]);
    expect(container.querySelector('[data-testid="entry-user"]')?.getAttribute('data-anchor-key')).toBe('src-u1');
    const toolRow = container.querySelector('[data-transcript-entry="t1"]');
    expect(toolRow?.getAttribute('data-anchor-key')).toBe('t1');
    expect(container.querySelectorAll('[data-transcript-entry]')).toHaveLength(1);
    act(() => root?.unmount());

    setPagedOlderHistory('empty-window', { hasMore: true, loading: false });
    try {
      const { scroller } = await mount('empty-window', []);
      history.older.mockClear();
      await act(async () => scroller().dispatchEvent(new Event('scroll')));
      expect(history.older).toHaveBeenCalledWith('empty-window');
    } finally {
      clearPagedOlderHistory('empty-window');
    }
  });
});

describe('catch-up cues', () => {
  async function mount(store: Store<SessionState>, sessionId: string, host: HTMLElement): Promise<Root> {
    const r = createRoot(host);
    await act(async () => r.render(createElement(Transcript, { store, sessionId, empty: createElement('div') })));
    return r;
  }
  /** jsdom reports no height at mount; one more entry lets the transcript take its first real layout. */
  async function settle(store: Store<SessionState>): Promise<void> {
    await act(async () => {
      store.setState((state) => ({
        ...state,
        entries: [...state.entries, { kind: 'user' as const, id: 'u0', text: 'zero' }],
      }));
    });
  }
  function scroller(host: HTMLElement): HTMLElement {
    const element = host.querySelector<HTMLElement>('[data-testid="timeline"]')!;
    Object.defineProperty(element, 'clientHeight', { value: 300, configurable: true });
    return element;
  }

  it('counts new messages per viewport, marks the first unread, and catches up on jump', async () => {
    const store = new Store<SessionState>({
      ...initialSessionState,
      entries: [{ kind: 'user' as const, id: 'u1', text: 'one' }],
    });
    const first = document.createElement('div');
    const second = document.createElement('div');
    root = await mount(store, 'session-catch-a', first);
    const other = await mount(store, 'session-catch-a', second);
    const reading = scroller(first);
    scroller(second);
    let height = 1000;
    Object.defineProperty(reading, 'scrollHeight', { get: () => height, configurable: true });
    await settle(store);
    // Only the first viewport leaves the tail.
    await act(async () => reading.dispatchEvent(new WheelEvent('wheel', { deltaY: -40, bubbles: true })));
    height = 1400;
    await act(async () => {
      store.setState((state) => ({
        ...state,
        entries: [
          ...state.entries,
          { kind: 'user' as const, id: 'u2', text: 'two' },
          { kind: 'user' as const, id: 'u3', text: 'three' },
        ],
      }));
    });
    const pill = first.querySelector<HTMLButtonElement>('[data-testid="timeline-jump"]')!;
    expect(pill.textContent).toContain('2 new messages');
    expect(pill.dataset.catchUp).toBe('unread');
    expect(pill.className).toContain('bg-po-tint-green');
    expect(pill.className).toContain('motion-reduce:animate-none');
    const divider = first.querySelector('[data-testid="timeline-new-divider"]')!;
    expect(divider.textContent).toBe('New messages');
    expect(divider.parentElement?.querySelector('[data-transcript-entry="u2"], [data-anchor-key]')).not.toBeNull();
    expect(pill.parentElement?.getAttribute('aria-live')).toBe('polite');
    // The other viewport stayed at the tail and shows nothing.
    expect(second.querySelector('[data-testid="timeline-jump"]')).toBeNull();
    expect(second.querySelector('[data-testid="timeline-new-divider"]')).toBeNull();

    await act(async () => pill.click());
    expect(first.querySelector('[data-testid="timeline-jump"]')).toBeNull();
    expect(first.querySelector('[data-testid="timeline-new-divider"]')).toBeNull();
    act(() => other.unmount());
  });

  it('says Po is working when it streams below a reader with nothing new yet', async () => {
    const store = new Store<SessionState>({
      ...initialSessionState,
      entries: [{ kind: 'user' as const, id: 'u1', text: 'one' }],
    });
    const host = document.createElement('div');
    root = await mount(store, 'session-catch-b', host);
    const element = scroller(host);
    Object.defineProperty(element, 'scrollHeight', { value: 800, configurable: true });
    await settle(store);
    element.scrollTop = 250;
    await act(async () => element.dispatchEvent(new Event('scroll')));
    expect(host.querySelector('[data-testid="timeline-jump"]')).toBeNull();
    await act(async () => {
      sessionStoreFor('session-catch-b').setState((state) => ({ ...state, streaming: true }));
    });
    expect(host.querySelector('[data-testid="timeline-jump"]')).toBeNull();
    await act(async () => {
      store.setState((state) => ({ ...state, streaming: true }));
    });
    expect(host.querySelector('[data-testid="timeline-jump"]')?.textContent).toContain(
      'Po is working · Jump to latest',
    );
    dropSessionStore('session-catch-b');
  });

  it('offers a quiet jump more than one viewport up', async () => {
    const store = new Store<SessionState>({
      ...initialSessionState,
      entries: [{ kind: 'user' as const, id: 'u1', text: 'one' }],
    });
    const host = document.createElement('div');
    root = await mount(store, 'session-catch-c', host);
    const element = scroller(host);
    Object.defineProperty(element, 'scrollHeight', { value: 2000, configurable: true });
    await settle(store);
    element.scrollTop = 100;
    await act(async () => element.dispatchEvent(new Event('scroll')));
    const jump = host.querySelector<HTMLButtonElement>('[data-testid="timeline-jump"]')!;
    expect(jump.dataset.catchUp).toBe('away');
    expect(jump.textContent).toBe('Jump to latest');
    expect(jump.className).toContain('right-3');
    expect(jump.className).toContain('[@media(pointer:coarse)]:min-h-11');
  });

  it('turns the detached pill jade when newer activity arrives', async () => {
    const store = new Store<SessionState>({
      ...initialSessionState,
      hasNewerHistory: true,
      entries: [{ kind: 'user' as const, id: 'u1', text: 'one' }],
    });
    const host = document.createElement('div');
    root = await mount(store, 'session-catch-d', host);
    const calm = host.querySelector<HTMLButtonElement>('[data-testid="timeline-jump"]')!;
    expect(calm.textContent).toContain('Viewing earlier history · Jump to latest');
    expect(calm.className).not.toContain('bg-po-tint-green');
    await act(async () => {
      historyStore.setState((state) => ({
        ...state,
        'session-catch-d': { ...state['session-catch-d']!, newerActivityWhileDetached: true },
      }));
    });
    const fresh = host.querySelector<HTMLButtonElement>('[data-testid="timeline-jump"]')!;
    expect(fresh.textContent).toContain('New messages · Jump to latest');
    expect(fresh.className).toContain('bg-po-tint-green');
  });
});
