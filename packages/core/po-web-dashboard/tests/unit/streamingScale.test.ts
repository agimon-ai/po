// @vitest-environment jsdom
import { createElement } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it } from 'vitest';

import { firstSettingsMismatch, sharesStreamingPrefix, type TimelineEntry } from '../../src/web/lib/sessionModel';
import {
  applySessionBacklog,
  applySessionRemoved,
  applySessionsSnapshot,
  changedSessionIds,
  resetSessions,
  sessionsStore,
  setActiveSession,
} from '../../src/web/stores/sessionsStore';
import {
  applySessionFrame,
  dropSessionStore,
  resetSessionStores,
  sessionStoreFor,
  useActiveSession,
} from '../../src/web/stores/sessionStore';

afterEach(() => {
  resetSessionStores();
  resetSessions();
});

const delta = { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'x' } };

it.each([true, false])('reuses the held-message lookup across deltas and invalidates on queue edits (%s)', (held) => {
  const store = sessionStoreFor('s');
  const queued: TimelineEntry = { kind: 'queued', id: 'queued', text: 'pending', settingsMismatch: held };
  const entries: TimelineEntry[] = [queued, { kind: 'assistant', id: 'live', text: '', thinking: '', streaming: true }];
  let reads = 0;
  Object.defineProperty(entries, 0, {
    get: () => {
      reads++;
      return queued;
    },
  });
  store.setState((state) => ({ ...state, entries }));
  let previous = store.state.entries;
  for (let i = 0; i < 8; i++) {
    applySessionFrame('s', delta);
    expect(sharesStreamingPrefix(previous, store.state.entries)).toBe(true);
    previous = store.state.entries;
    expect(firstSettingsMismatch(store.state.entries)).toBe(held ? queued : undefined);
  }
  expect(reads).toBe(1);
  const changed = { ...queued, settingsMismatch: !held };
  store.setState((state) => ({ ...state, entries: [changed, state.entries.at(-1)!] }));
  applySessionFrame('s', delta);
  expect(sharesStreamingPrefix(previous, store.state.entries)).toBe(false);
  expect(firstSettingsMismatch(store.state.entries)).toBe(held ? undefined : changed);
});

it('matches sequential reduction across mixed token bursts, snapshots and usage resets', () => {
  const ticks: (() => void)[] = [];
  const options = { scheduleTail: (flush: () => void) => ticks.push(flush) };
  const thinking = { type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', delta: 'why' } };
  const cost = { ...delta, usage: { cost: { total: 0.25 } } };
  const snapshot = { ...delta, message: { role: 'assistant', content: 'fresh', timestamp: 10 } };
  for (const frames of [
    [delta, thinking, cost],
    [cost, delta, snapshot, thinking, ...Array(1000).fill(delta)],
  ]) {
    for (const frame of frames) {
      applySessionFrame('direct', frame);
      applySessionFrame('batched', frame, options);
    }
    expect(ticks).toHaveLength(1);
    ticks.shift()!();
    const actual = sessionStoreFor('batched').state;
    const expected = sessionStoreFor('direct').state;
    expect(actual.entries).toEqual(expected.entries);
    expect(actual.entries.at(-1)?.entryRevision).toBe(expected.entries.at(-1)?.entryRevision);
    expect(actual.liveCost).toBe(expected.liveCost);
  }
});

it('publishes ordered updates once, drains before completion and fences stale callbacks', () => {
  const ticks: (() => void)[] = [];
  const options = { scheduleTail: (flush: () => void) => ticks.push(flush) };
  const store = sessionStoreFor('s');
  applySessionFrame('s', delta, options);
  applySessionFrame('s', delta, options);
  expect(ticks).toHaveLength(1);
  expect(store.state.entries).toHaveLength(0);
  ticks[0]!();
  const snapshot = store.state.entries;
  expect(snapshot.at(-1)?.entryRevision).toBe(2);
  applySessionFrame('s', delta, options);
  applySessionFrame('s', { type: 'message_end', message: { role: 'assistant' } });
  ticks[1]!();
  expect(snapshot.at(-1)).toMatchObject({ text: 'xx', streaming: true });
  expect(store.state.entries.at(-1)).toMatchObject({ text: 'xxx', streaming: false });
  applySessionFrame('s', delta, options);
  dropSessionStore('s');
  ticks[2]!();
  expect(sessionStoreFor('s').state.entries).toHaveLength(0);
});

it('preserves a 4,000-character turn across uneven bursts and a stalled final frame', () => {
  const text = 'abcdefghij0123456789'.repeat(200);
  const ticks: (() => void)[] = [];
  const options = { scheduleTail: (flush: () => void) => ticks.push(flush) };
  const store = sessionStoreFor('burst');
  let offset = 0;
  for (const size of [1, 37, 512, 1300, 2150]) {
    for (const char of text.slice(offset, offset + size)) {
      applySessionFrame('burst', { ...delta, assistantMessageEvent: { type: 'text_delta', delta: char } }, options);
    }
    offset += size;
    expect(ticks).toHaveLength(1);
    if (offset === text.length) break;
    ticks.shift()!();
    expect(store.state.entries.at(-1)).toMatchObject({ text: text.slice(0, offset), streaming: true });
  }
  applySessionFrame('burst', { type: 'message_end', message: { role: 'assistant' } });
  expect(store.state.entries.at(-1)).toMatchObject({ text, streaming: false });
  const completed = store.state.entries;
  ticks.shift()!();
  expect(store.state.entries).toBe(completed);
});
it('diffs a single session, skipped snapshots and owner generations', () => {
  applySessionsSnapshot({ sessions: ['a', 'b'].map((id) => ({ id, createdAt: '2026-01-01' })) });
  const before = sessionsStore.state;
  applySessionBacklog('a', 1, 0);
  const next = sessionsStore.state;
  expect(changedSessionIds(before, next)).toEqual(['a']);
  applySessionRemoved({ sessionId: 'b' });
  expect(changedSessionIds(next, sessionsStore.state)).toEqual(['b']);
  expect(changedSessionIds(before, sessionsStore.state)).toEqual(['a', 'b']);
  expect(changedSessionIds(next, { ...next, hostAuthOwnerEpochs: { default: 1 } })).toEqual(['a', 'b']);
});

// Include React subscription and DOM commit, but not native layout or Markdown.
// Gate on work rather than noisy wall time: no prefix reads and one commit per tick.
it.each([50, 250, 1000])('streams through the active tail selector with %i committed entries', (size) => {
  const store = sessionStoreFor('s');
  setActiveSession('s');
  const entries = Array.from({ length: size }, (_, index): TimelineEntry => ({
    kind: 'assistant',
    id: String(index),
    text: 'old',
    thinking: '',
    streaming: false,
  }));
  let reads = 0;
  const first = entries[0];
  Object.defineProperty(entries, 0, {
    get: () => {
      reads++;
      return first;
    },
  });
  entries.push({ kind: 'assistant', id: 'live', text: '', thinking: '', streaming: true });
  store.setState((state) => ({ ...state, entries }));
  const container = document.createElement('div');
  const root = createRoot(container);
  let renders = 0;
  function Tail() {
    const tail = useActiveSession((state) => state.entries.at(-1));
    renders++;
    return tail?.kind === 'assistant' ? tail.text : '';
  }
  const durations: number[] = [];
  try {
    flushSync(() => root.render(createElement(Tail)));
    for (let i = 0; i < 220; i++) {
      const start = performance.now();
      const ticks: (() => void)[] = [];
      const options = { scheduleTail: (flush: () => void) => ticks.push(flush) };
      applySessionFrame('s', { type: 'message_update', message: { role: 'assistant', content: String(i) } }, options);
      applySessionFrame('s', delta, options);
      flushSync(ticks[0]!);
      if (i >= 20) durations.push(performance.now() - start);
    }
    durations.sort((a, b) => a - b);
    console.info({ size, medianMs: durations[100], p95Ms: durations[189], reads, renders });
    expect(container.textContent).toBe('219x');
    expect(renders).toBe(221);
    expect(reads).toBe(0);
    expect(store.state.entries[0]).toBe(first);
    expect(store.state.entries.at(-1)?.entryRevision).toBe(440);
  } finally {
    flushSync(() => root.unmount());
  }
});
