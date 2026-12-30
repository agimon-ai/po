import { afterEach, expect, it, vi } from 'vitest';

import { bindNativeDashboardLogger } from '../src/screens/nativeDashboardLogger';
import { createTranscriptNavigation } from '../src/screens/transcriptNavigation';

const window = {
  rows: [
    { id: 'group', role: 'tools' as const, text: '' },
    { id: 'q', role: 'tool' as const, text: '' },
  ],
  retained: new Set(['q']),
  requests: new Map([['q', 'request']]),
  loadingOlder: false,
  older: () => false,
};

afterEach(() => {
  vi.useRealTimers();
});

it('waits for both the visible row and mounted heading, re-resolving after a prepend', async () => {
  vi.useFakeTimers();
  const nav = createTranscriptNavigation('s');
  const { bridge } = nav;
  const focus = vi.fn();
  const scrollToIndex = vi.fn();
  nav.list.current = { scrollToIndex, scrollToEnd: vi.fn(), recomputeViewableItems: vi.fn() };
  nav.update(window);
  expect(bridge.resolve?.('other', 'request')).toBeUndefined();
  expect(bridge.resolve?.('s', 'request')).toBe('q');
  bridge.registerTarget?.('s', 'request', focus);
  expect(bridge.isVisible('s', 'q')).toBe(false);
  const pending = bridge.focus('s', 'q');
  await vi.advanceTimersByTimeAsync(100);
  expect(focus).not.toHaveBeenCalled();
  bridge.registerTarget?.('s', 'request', null);
  nav.report([{ key: 'q' }]);
  nav.update({ ...window, rows: [{ id: 'prior', role: 'user', text: '' }, ...window.rows] });
  await vi.advanceTimersByTimeAsync(100);
  expect(scrollToIndex.mock.calls.map(([params]) => params.index)).toEqual([1, 2]);
  expect(bridge.isVisible('s', 'q')).toBe(false);
  bridge.registerTarget?.('s', 'request', focus);
  expect(bridge.isVisible('s', 'q')).toBe(true);
  await vi.advanceTimersByTimeAsync(50);
  expect(await pending).toBe(true);
  expect(focus).toHaveBeenCalledOnce();
  nav.setActive(false, true);
  expect(bridge.isVisible('s', 'q')).toBe(false);
  expect(await bridge.focus('s', 'q')).toBe(false);
  nav.detach();
  expect(bridge.isVisible('s', 'q')).toBe(false);
});

it('bounds paging, rejects ambiguous anchors and falls back when focus fails', async () => {
  vi.useFakeTimers();
  const nav = createTranscriptNavigation('s');
  const older = vi.fn(() => true);
  nav.update({
    ...window,
    older,
    requests: new Map([
      ['q', 'request'],
      ['other', 'request'],
    ]),
  });
  expect(nav.bridge.resolve?.('s', 'request')).toBeUndefined();
  const pending = nav.revealRequest('missing');
  await vi.runAllTimersAsync();
  expect(await pending).toBe(false);
  expect(older).toHaveBeenCalledTimes(3);
  nav.update(window);
  const failed = nav.bridge.focus('s', 'q');
  await vi.runAllTimersAsync();
  expect(await failed).toBe(false);
  expect(nav.bridge.resolve?.('s', 'request')).toBeUndefined();
});

it('reveals a message on load once and requires viewport evidence for suppression', () => {
  const nav = createTranscriptNavigation('s');
  const scrollToIndex = vi.fn();
  const consumed = vi.fn();
  nav.list.current = { scrollToIndex, scrollToEnd: vi.fn(), recomputeViewableItems: vi.fn() };
  nav.update(window);
  nav.revealMessage('m', consumed);
  expect(consumed).not.toHaveBeenCalled();
  nav.update({ ...window, rows: [...window.rows, { id: 'row', sourceEntryId: 'm', role: 'user', text: 'Test' }] });
  expect(scrollToIndex).toHaveBeenCalledWith(expect.objectContaining({ index: 2 }));
  expect(nav.isMessageVisible('m')).toBe(false);
  nav.report([{ key: 'row' }]);
  expect(nav.isMessageVisible('m')).toBe(true);
  expect(nav.isMessageVisible('other')).toBe(false);
  nav.setActive(true, false);
  expect(nav.isMessageVisible('m')).toBe(false);
  nav.detach();
  expect(consumed).toHaveBeenCalledOnce();
});

it('waits for a delayed request, then its row and list without repeating exhausted paging', async () => {
  vi.useFakeTimers();
  const nav = createTranscriptNavigation('s');
  const older = vi.fn(() => false);
  nav.update({ ...window, requests: new Map(), older });
  const pending = nav.revealRequest('request');
  await vi.advanceTimersByTimeAsync(200);
  expect(older).toHaveBeenCalledOnce();
  nav.update({ ...window, rows: [] });
  await vi.advanceTimersByTimeAsync(200);
  nav.update(window);
  await vi.advanceTimersByTimeAsync(100);
  const scrollToIndex = vi.fn();
  nav.list.current = { scrollToIndex, scrollToEnd: vi.fn(), recomputeViewableItems: vi.fn() };
  nav.bridge.registerTarget?.('s', 'request', vi.fn());
  nav.report([{ key: 'q' }]);
  await vi.runAllTimersAsync();
  expect(await pending).toBe(true);
  expect(scrollToIndex).toHaveBeenCalledOnce();
});

it('cancels outstanding navigation when leaving the reader, even after returning', async () => {
  vi.useFakeTimers();
  const nav = createTranscriptNavigation('s');
  const older = vi.fn(() => true);
  nav.update({ ...window, older });
  const pending = nav.revealRequest('missing');
  nav.setActive(true, false);
  expect(await nav.revealRequest('missing')).toBe(false);
  nav.setActive(true, true);
  await vi.runAllTimersAsync();
  expect(await pending).toBe(false);
  expect(older).toHaveBeenCalledOnce();

  const consumed = vi.fn();
  nav.revealMessage('q', consumed);
  nav.detach();
  nav.list.current = { scrollToIndex: vi.fn(), scrollToEnd: vi.fn(), recomputeViewableItems: vi.fn() };
  nav.update(window);
  expect(consumed).not.toHaveBeenCalled();
});

it('does not recompute visibility after a cancelled scroll completes', async () => {
  vi.useFakeTimers();
  const nav = createTranscriptNavigation('s');
  nav.update(window);
  const recomputeViewableItems = vi.fn();
  const scrollToIndex = vi.fn(() => new Promise<void>((resolve) => setTimeout(resolve, 100)));
  nav.list.current = { scrollToIndex, scrollToEnd: vi.fn(), recomputeViewableItems };
  const pending = nav.bridge.focus('s', 'q');
  await vi.advanceTimersByTimeAsync(50);
  expect(scrollToIndex).toHaveBeenCalledOnce();
  nav.setActive(true, false);
  await vi.runAllTimersAsync();
  expect(await pending).toBe(false);
  expect(recomputeViewableItems).not.toHaveBeenCalled();
  expect(nav.bridge.resolve?.('s', 'request')).toBe('q');
});

it('routes focus and reveal scroll failures through the bound logger', async () => {
  vi.useFakeTimers();
  const focusError = new Error('focus boom');
  const revealError = new Error('reveal boom');
  const warn = vi.fn();
  const release = bindNativeDashboardLogger({ warn });
  try {
    const nav = createTranscriptNavigation('s');
    const scrollToIndex = vi.fn().mockRejectedValueOnce(focusError).mockRejectedValueOnce(revealError);
    nav.list.current = { scrollToIndex, scrollToEnd: vi.fn(), recomputeViewableItems: vi.fn() };
    nav.update(window);

    const focused = nav.bridge.focus('s', 'q');
    await vi.runAllTimersAsync();
    expect(await focused).toBe(false);
    expect(warn).toHaveBeenCalledWith('Could not focus the native transcript row', { error: focusError });

    nav.revealMessage('q', vi.fn());
    await vi.runAllTimersAsync();
    expect(warn).toHaveBeenCalledWith('Could not reveal the native message', { error: revealError });
  } finally {
    release();
  }
});
