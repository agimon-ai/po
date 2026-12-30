/// <reference lib="dom" />
// @vitest-environment jsdom
import { act, createElement, type ReactNode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const mocked = vi.hoisted(() => {
  let reduceMotion = false;
  let listener: ((enabled: boolean) => void) | undefined;
  const start = vi.fn();
  const stop = vi.fn();
  const setValue = vi.fn();
  return {
    get reduceMotion() {
      return reduceMotion;
    },
    setReduceMotion(next: boolean) {
      reduceMotion = next;
    },
    emit(next: boolean) {
      reduceMotion = next;
      listener?.(next);
    },
    setListener(fn: ((enabled: boolean) => void) | undefined) {
      listener = fn;
    },
    start,
    stop,
    setValue,
  };
});

vi.mock('react-native', () => ({
  AccessibilityInfo: {
    isReduceMotionEnabled: vi.fn(() => Promise.resolve(mocked.reduceMotion)),
    addEventListener: vi.fn((_event: string, cb: (enabled: boolean) => void) => {
      mocked.setListener(cb);
      return { remove: () => mocked.setListener(undefined) };
    }),
  },
  Animated: {
    Value: class {
      setValue = mocked.setValue;
    },
    View: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
    loop: vi.fn(() => ({ start: mocked.start, stop: mocked.stop })),
    sequence: vi.fn((items: unknown[]) => items),
    timing: vi.fn((_value: unknown, config: unknown) => config),
  },
}));

vi.mock('react-native-unistyles', () => ({
  StyleSheet: {
    create: () => Object.assign({ dot: {} }, { useVariants: vi.fn() }),
  },
  useUnistyles: () => ({
    theme: { colors: { faint: '#888888' } },
  }),
}));

import { Dot } from '../src/components/Dot';
import { bindNativeComponentsLogger } from '../src/lib/logger';

const domClient = 'react-dom/client';
const { createRoot }: { createRoot(container: Element): { render(children: ReactNode): void; unmount(): void } } =
  await import(domClient);

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.clearAllMocks();
  mocked.setReduceMotion(false);
  mocked.setListener(undefined);
  container = document.createElement('div');
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
});

it('pulses when reduced motion is off and stops pulsing when reduced motion turns on', async () => {
  await act(async () => {
    root.render(createElement(Dot, { tone: 'yellow', pulse: true }));
    await Promise.resolve();
  });
  expect(mocked.start).toHaveBeenCalledTimes(1);

  await act(async () => {
    mocked.emit(true);
  });
  expect(mocked.stop).toHaveBeenCalledTimes(1);
  expect(mocked.setValue).toHaveBeenCalledWith(1);
});

it('never starts a pulse animation when reduced motion is already enabled', async () => {
  mocked.setReduceMotion(true);
  await act(async () => {
    root.render(createElement(Dot, { tone: 'yellow', pulse: true }));
    await Promise.resolve();
  });
  expect(mocked.stop).toHaveBeenCalled();
  expect(mocked.setValue).toHaveBeenCalledWith(1);
});

it('stops the pulse on blur and restarts once on focus', async () => {
  const render = (isSurfaceActive: boolean) =>
    act(async () => root.render(createElement(Dot, { pulse: true, isSurfaceActive })));
  await render(true);
  await render(false);
  expect(mocked.stop).toHaveBeenCalledTimes(1);
  mocked.emit(false);
  expect(mocked.start).toHaveBeenCalledTimes(1);
  await render(true);
  expect(mocked.start).toHaveBeenCalledTimes(2);
});

it('logs reduced-motion query failures through the bound logger and keeps pulsing safely', async () => {
  const { AccessibilityInfo } = await import('react-native');
  const queryError = new Error('reduced motion unavailable');
  vi.mocked(AccessibilityInfo.isReduceMotionEnabled).mockRejectedValueOnce(queryError);
  const warn = vi.fn();
  const release = bindNativeComponentsLogger({ warn });
  try {
    await act(async () => {
      root.render(createElement(Dot, { tone: 'yellow', pulse: true }));
      await Promise.resolve();
    });
    expect(warn).toHaveBeenCalledWith('Dot: failed to query reduced motion preference.', { error: queryError });
    expect(mocked.start).toHaveBeenCalledTimes(1);
  } finally {
    release();
  }
});
