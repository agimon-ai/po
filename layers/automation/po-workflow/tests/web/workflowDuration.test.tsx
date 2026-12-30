// @vitest-environment jsdom
import { Profiler, act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';

import { WorkflowDuration } from '../../src/extensions/workspaces/sessions/(frontend)/_components/WorkflowDuration';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
afterEach(() => vi.useRealTimers());

it('ages seconds and bare minute text without React commits, then cleans up', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(100_000);
  const container = document.createElement('div');
  const root = createRoot(container);
  const commits = vi.fn();
  await act(async () =>
    root.render(
      createElement(
        Profiler,
        { id: 'clock', onRender: commits },
        createElement(WorkflowDuration, { startedAt: 100_000, seconds: true }),
        createElement(WorkflowDuration, { startedAt: 100_000 }),
      ),
    ),
  );
  expect(container.textContent).toBe('0s<1m');
  const rendered = commits.mock.calls.length;
  await act(async () => vi.advanceTimersByTimeAsync(65_000));
  expect(container.textContent).toBe('1m 5s1m');
  expect(commits).toHaveBeenCalledTimes(rendered);
  await act(async () => root.unmount());
  expect(vi.getTimerCount()).toBe(0);
});

it('keeps fixed stories and finished spans static, and responds to changed timestamps', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(100_000);
  const container = document.createElement('div');
  const root = createRoot(container);
  await act(async () => root.render(createElement(WorkflowDuration, { startedAt: 0, endedAt: 10_000, seconds: true })));
  expect(container.textContent).toBe('10s');
  expect(vi.getTimerCount()).toBe(0);
  await act(async () => root.render(createElement(WorkflowDuration, { startedAt: 0, now: 20_000, seconds: true })));
  expect(container.textContent).toBe('20s');
  expect(vi.getTimerCount()).toBe(0);
  await act(async () => root.unmount());
});
