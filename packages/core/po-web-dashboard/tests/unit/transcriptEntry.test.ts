// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';

import { useTranscriptNavigation } from '../../src/web/features/session/useTranscriptNavigation';
import {
  getInAppNoticeState,
  setPendingNoticeFocus,
  completeNoticeNavigation,
} from '../../src/web/stores/inAppNoticeStore';
import { transcriptEntry } from '../../src/web/stores/transcriptEntryStore';

it('does not consume a replacement intent on late completion', () => {
  const first = { sessionId: 's', ref: { kind: 'feedback', id: 'r' } } as const;
  const replacement = { ...first };
  setPendingNoticeFocus(replacement);
  completeNoticeNavigation(first);
  expect(getInAppNoticeState().pendingFocus).toBe(replacement);
  completeNoticeNavigation(replacement);
  expect(getInAppNoticeState().pendingFocus).toBeNull();
});

it('tracks the exact active card from page request through mount, focus, visibility and recycling', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.useFakeTimers();
  const root = createRoot(document.createElement('div'));
  const viewport = document.createElement('div');
  document.body.append(viewport);
  const wrapper = document.createElement('div');
  wrapper.dataset.transcriptEntry = 'entry';
  const card = document.createElement('section');
  card.dataset.feedbackId = 'r';
  card.tabIndex = -1;
  card.scrollIntoView = vi.fn();
  card.getBoundingClientRect = () => new DOMRect(0, 0, 100, 100);
  let intersect: () => void = () => {};
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      constructor(listener: (records: unknown[]) => void, options: IntersectionObserverInit) {
        expect(options.root).toBe(viewport);
        intersect = () => listener([{ target: card, isIntersecting: true, intersectionRatio: 0.01 }]);
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  const view: Parameters<typeof useTranscriptNavigation>[0] = {
    sessionId: 's',
    authGeneration: 'actor',
    scroller: { current: viewport },
    units: [],
    retained: new Map(),
    hasOlder: true,
    loadingOlder: false,
    page: vi.fn(() => true),
    pause: vi.fn(),
    scroll: vi.fn(),
    fallback: vi.fn(),
  };
  function Reader() {
    useTranscriptNavigation({ ...view });
    return null;
  }
  const render = () => act(async () => root.render(createElement(Reader)));
  try {
    setPendingNoticeFocus({ sessionId: 's', ref: { kind: 'feedback', id: 'r' } });
    await render();
    expect(view.page).toHaveBeenCalledOnce();
    view.units = [
      { kind: 'single', entry: { kind: 'assistant', id: 'entry', streaming: false, thinking: '', text: '' }, index: 0 },
    ];
    view.retained = new Map([['entry', 'r']]);
    await render();
    await act(async () => vi.advanceTimersByTimeAsync(50));
    expect(view.scroll).toHaveBeenCalledWith(0);
    expect(getInAppNoticeState().pendingFocus).not.toBeNull();
    expect(transcriptEntry.resolve?.('s', 'r')).toBe('entry');
    expect(transcriptEntry.resolve?.('other', 'r')).toBeUndefined();
    expect(await transcriptEntry.focus('other', 'entry')).toBe(false);
    wrapper.append(card);
    viewport.append(wrapper);
    await act(async () => vi.advanceTimersByTimeAsync(50));
    expect(document.activeElement).toBe(card);
    expect(getInAppNoticeState().pendingFocus).toBeNull();
    expect(view.fallback).not.toHaveBeenCalled();
    expect(transcriptEntry.isVisible('s', 'entry')).toBe(false);
    intersect();
    expect(transcriptEntry.isVisible('s', 'entry')).toBe(true);
    card.dataset.feedbackId = 'recycled';
    await Promise.resolve();
    expect(transcriptEntry.isVisible('s', 'entry')).toBe(false);
    const focus = transcriptEntry.focus('s', 'entry');
    view.authGeneration = 'different';
    await render();
    await act(async () => vi.advanceTimersByTimeAsync(50));
    expect(await focus).toBe(false);
    // A verified receipt with no mount falls back to the full editable Activity item.
    await act(async () => setPendingNoticeFocus({ sessionId: 's', ref: { kind: 'feedback', id: 'r' } }));
    await act(async () => vi.advanceTimersByTimeAsync(5050));
    expect(view.fallback).toHaveBeenCalledOnce();
    expect(transcriptEntry.resolve?.('s', 'r')).toBeUndefined();
    expect(getInAppNoticeState().pendingFocus).toBeNull();
  } finally {
    await act(async () => root.unmount());
    viewport.remove();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    setPendingNoticeFocus(null);
  }
});
