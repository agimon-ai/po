import { afterEach, expect, it, vi } from 'vitest';

import { createThreadJournals } from '../../../../../src/server/threadJournals';

const thread = { readTranscriptPage: vi.fn() };

afterEach(() => {
  vi.useRealTimers();
});

it('follows a thread when its owner says it is ready, without polling', () => {
  vi.useFakeTimers();
  let ready: (() => void) | undefined;
  let present = false;
  const journals = createThreadJournals({
    resolve: () => (present ? thread : undefined),
    watch: (_sessionId, _threadId, wake) => {
      ready = wake;
      return () => {
        ready = undefined;
      };
    },
  });
  const frames: unknown[] = [];
  journals.onFrame(({ frame }) => frames.push(frame));
  expect(journals.subscribe('s1', 't1')).toEqual([]);
  expect(vi.getTimerCount()).toBe(0);
  present = true;
  ready?.();
  expect(frames).toEqual([{ type: 'transcript_ready' }]);
  ready?.();
  expect(frames).toHaveLength(1);
  journals.close();
});

it('polls a thread whose owner cannot say when it is ready, and stops the watch on unsubscribe', () => {
  vi.useFakeTimers();
  let present = false;
  const unwatch = vi.fn();
  const journals = createThreadJournals({
    resolve: (sessionId) => (present && sessionId === 'polled' ? thread : undefined),
    watch: (sessionId) => (sessionId === 'polled' ? undefined : unwatch),
  });
  const frames: unknown[] = [];
  journals.onFrame(({ frame }) => frames.push(frame));
  journals.subscribe('polled', 't1');
  journals.subscribe('watched', 't1');
  present = true;
  vi.advanceTimersByTime(250);
  expect(frames).toEqual([{ type: 'transcript_ready' }]);
  expect(vi.getTimerCount()).toBe(0);
  journals.unsubscribe('watched', 't1');
  expect(unwatch).toHaveBeenCalledOnce();
  journals.close();
});

it('leaves watched threads to their owner while polling another, and ignores a readiness call after unsubscribe', () => {
  vi.useFakeTimers();
  let ready: (() => void) | undefined;
  const resolve = vi.fn((_sessionId: string, _threadId: string) => undefined as typeof thread | undefined);
  const journals = createThreadJournals({
    resolve,
    watch: (sessionId, _threadId, wake) => {
      if (sessionId === 'polled') return undefined;
      ready = wake;
      return () => undefined;
    },
  });
  const frames: unknown[] = [];
  journals.onFrame(({ frame }) => frames.push(frame));
  journals.subscribe('polled', 't1');
  journals.subscribe('watched', 't1');
  resolve.mockClear();
  vi.advanceTimersByTime(250);
  expect(resolve.mock.calls.map(([sessionId]) => sessionId)).toEqual(['polled']);
  journals.unsubscribe('watched', 't1');
  resolve.mockReturnValue(thread);
  ready?.();
  expect(frames).toEqual([]);
  journals.close();
});

it('stops unresolved polling after the last subscriber leaves', () => {
  vi.useFakeTimers();
  const resolve = vi.fn(() => undefined);
  const journals = createThreadJournals({ resolve });
  journals.subscribe('s1', 't1');
  journals.subscribe('s1', 't1');
  journals.unsubscribe('s1', 't1');
  resolve.mockClear();
  vi.advanceTimersByTime(250);
  expect(resolve).toHaveBeenCalledOnce();
  journals.unsubscribe('s1', 't1');
  expect(vi.getTimerCount()).toBe(0);
  vi.advanceTimersByTime(1_000);
  expect(resolve).toHaveBeenCalledOnce();
  journals.close();
});
