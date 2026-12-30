/// <reference lib="dom" />
// @vitest-environment jsdom
import { act, createElement, type ReactNode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const calls = vi.hoisted(() => ({
  appState: 'active',
  appListeners: new Set<() => void>(),
  writes: new Set<() => void>(),
  renders: vi.fn(),
}));
// A shared value write updates the text node directly, the way the UI thread draws it, with no React render.
vi.mock('react-native-reanimated', async () => {
  const { useEffect, useRef } = await import('react');
  return {
    useSharedValue: (initial: string) =>
      useRef({
        current: initial,
        get value() {
          return this.current;
        },
        set value(next: string) {
          this.current = next;
          calls.writes.forEach((write) => write());
        },
      }).current,
    useAnimatedProps: (read: () => { text: string }) => read,
    default: {
      createAnimatedComponent:
        () =>
        ({ animatedProps }: { animatedProps: () => { text: string } }) => {
          calls.renders();
          const ref = useRef<HTMLSpanElement>(null);
          useEffect(() => {
            const write = () => {
              if (ref.current) ref.current.textContent = animatedProps().text;
            };
            calls.writes.add(write);
            write();
            return () => {
              calls.writes.delete(write);
            };
          }, [animatedProps]);
          return createElement('span', { ref });
        },
    },
  };
});
vi.mock('react-native', () => ({
  TextInput: 'input',
  AppState: {
    get currentState() {
      return calls.appState;
    },
    addEventListener: (_event: string, listener: () => void) => {
      calls.appListeners.add(listener);
      return { remove: () => calls.appListeners.delete(listener) };
    },
  },
}));
vi.mock('react-native-unistyles', () => ({ StyleSheet: { create: (styles: object) => styles } }));

import { LiveDuration } from '../src/components/LiveDuration';
import { SurfaceActivityContext, useSurfaceFreeze } from '../src/exports/surfaceActivity';

const domClient = 'react-dom/client';
const { createRoot }: { createRoot(container: Element): { render(children: ReactNode): void; unmount(): void } } =
  await import(domClient);
let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.useFakeTimers();
  vi.setSystemTime(0);
  calls.appState = 'active';
  calls.appListeners.clear();
  calls.writes.clear();
  calls.renders.mockClear();
  container = document.createElement('div');
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.useRealTimers();
});

const setAppState = async (state: string) =>
  act(async () => {
    calls.appState = state;
    calls.appListeners.forEach((listener) => listener());
  });

it('ages a custom clock without rendering, sleeps in the background and cleans up', async () => {
  const clock = (now: number) => ({ text: `${Math.floor(now / 1000)}s`, nextMs: 1000 });
  await act(async () => root.render(createElement(LiveDuration, { clock })));
  expect(container.textContent).toBe('0s');
  const renders = calls.renders.mock.calls.length;
  await act(async () => vi.advanceTimersByTimeAsync(3000));
  expect(container.textContent).toBe('3s');
  expect(calls.renders).toHaveBeenCalledTimes(renders);

  await setAppState('background');
  expect(vi.getTimerCount()).toBe(0);
  await act(async () => vi.advanceTimersByTimeAsync(5000));
  expect(container.textContent).toBe('3s');
  await setAppState('active');
  expect(container.textContent).toBe('8s');
  expect(vi.getTimerCount()).toBe(1);

  await act(async () => root.unmount());
  expect(vi.getTimerCount()).toBe(0);
  expect(calls.appListeners.size).toBe(0);
  root = createRoot(container);
});

it('freezes a reading without nextMs and keeps the label format', async () => {
  await act(async () => root.render(createElement(LiveDuration, { clock: () => ({ text: 'done in 4m' }) })));
  expect(container.textContent).toBe('done in 4m');
  expect(vi.getTimerCount()).toBe(0);

  vi.setSystemTime(12 * 60_000);
  await act(async () => root.render(createElement(LiveDuration, { label: 'running', since: 0 })));
  expect(container.textContent).toBe('running · 12m');
  expect(vi.getTimerCount()).toBe(1);
});

it('pauses before the freeze frame, cancels stale frames and catches up only after thaw', async () => {
  const transitions: string[] = [];
  const clock = vi.fn((now: number) => ({ text: String(now), nextMs: 1 }));
  function Screen({ focused }: { focused: boolean }) {
    const { freeze, isSurfaceActive } = useSurfaceFreeze(focused);
    transitions.push(freeze ? 'frozen' : isSurfaceActive ? 'active' : 'paused');
    return createElement(
      SurfaceActivityContext.Provider,
      { value: isSurfaceActive },
      createElement(LiveDuration, { clock }),
    );
  }
  const render = (focused: boolean) => act(async () => root.render(createElement(Screen, { focused })));
  await render(true);
  await render(false);
  expect(transitions.at(-1)).toBe('paused');
  expect(calls.appListeners.size).toBe(0);
  await render(true);
  await act(async () => vi.advanceTimersByTimeAsync(20));
  expect(transitions).not.toContain('frozen');
  await render(false);
  clock.mockClear();
  await act(async () => vi.advanceTimersByTimeAsync(100));
  expect(transitions.at(-1)).toBe('frozen');
  expect(clock).not.toHaveBeenCalled();
  await render(true);
  expect(transitions.slice(-2)).toEqual(['paused', 'active']);
  expect(container.textContent).toBe('120');
  expect(vi.getTimerCount()).toBe(1);
});

it('rolls back pending and committed freezes without restarting blurred clocks', async () => {
  const clock = vi.fn((now: number) => ({ text: String(now), nextMs: 1 }));
  let frozen = false;
  function Screen({ focused }: { focused: boolean }) {
    const { freeze, isSurfaceActive } = useSurfaceFreeze(focused);
    frozen = freeze;
    return createElement(
      SurfaceActivityContext.Provider,
      { value: isSurfaceActive },
      createElement(LiveDuration, { clock }),
    );
  }
  const render = (focused: boolean) => act(async () => root.render(createElement(Screen, { focused })));
  try {
    await render(true);
    await render(false);
    for (const committed of [false, true]) {
      if (committed) {
        vi.stubGlobal('__PO_DISABLE_SURFACE_FREEZE__', false);
        await render(false);
        // jsdom draws a frame up to 32ms after the request, so wait past one whole frame.
        await act(async () => vi.advanceTimersByTimeAsync(100));
        expect(frozen).toBe(true);
      }
      vi.stubGlobal('__PO_DISABLE_SURFACE_FREEZE__', true);
      await render(false);
      expect(frozen).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
      expect(calls.appListeners.size).toBe(0);
      clock.mockClear();
      await act(async () => vi.advanceTimersByTimeAsync(100));
      expect(clock).not.toHaveBeenCalled();
    }
    await render(true);
    expect(vi.getTimerCount()).toBe(1);
  } finally {
    vi.unstubAllGlobals();
  }
});
