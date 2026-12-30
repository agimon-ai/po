import { createElement, type ReactNode } from 'react';
import { expect, it, vi } from 'vitest';

type Config = Record<string, unknown> & {
  onDeactivate: (event: { translationX: number }) => void;
  onUpdate: (event: { translationX: number }) => void;
};
const mocked = vi.hoisted(() => ({ pan: undefined as Config | undefined, impact: vi.fn() }));
vi.mock('react', async (original) => ({
  ...(await original<typeof import('react')>()),
  useState: (initial: unknown) => [initial, vi.fn()],
  useEffect: vi.fn(),
}));
vi.mock('react-native', () => ({ View: 'View', AccessibilityInfo: {} }));
vi.mock('react-native-unistyles', () => ({ StyleSheet: { create: () => ({}) } }));
vi.mock('react-native-gesture-handler', () => ({
  usePanGesture: (config: Config) => {
    mocked.pan = config;
    return config;
  },
  GestureDetector: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('react-native-reanimated', () => ({
  default: { View: 'Animated.View' },
  useSharedValue: (value: number) => ({ value }),
  useAnimatedStyle: (fn: () => unknown) => fn(),
  withSpring: (value: number) => value,
}));
vi.mock('@agimon-ai/po-core/native', () => ({ useT: () => (_key: string, fallback: string) => fallback }));
vi.mock('../src/lib/haptics', () => ({ impactLight: mocked.impact, selectionTick: vi.fn() }));
vi.mock('../src/icons/icons', () => ({}));

const { SwipeReply, swipeReplies, SWIPE_REPLY_DISTANCE } = await import('../src/components/SwipeReply');

it('replies once a released swipe passes the distance, with the stack offsets, and hands its gesture down', () => {
  expect(swipeReplies(SWIPE_REPLY_DISTANCE)).toBe(true);
  expect(swipeReplies(-SWIPE_REPLY_DISTANCE)).toBe(true);
  expect(swipeReplies(SWIPE_REPLY_DISTANCE - 1)).toBe(false);
  const onReply = vi.fn();
  const children = vi.fn(() => createElement('span'));
  SwipeReply({ onReply, children });
  expect(mocked.pan).toMatchObject({ activeOffsetX: [-12, 12], failOffsetY: [-8, 8], enabled: true });
  expect(children).toHaveBeenCalledWith(mocked.pan);
  mocked.pan?.onDeactivate({ translationX: 20 });
  expect(onReply).not.toHaveBeenCalled();
  mocked.pan?.onDeactivate({ translationX: 80 });
  expect(onReply).toHaveBeenCalledOnce();
  expect(mocked.impact).toHaveBeenCalledOnce();
});

it('hands no gesture down when off', () => {
  const children = vi.fn(() => null);
  SwipeReply({ onReply: vi.fn(), enabled: false, children });
  expect(children).toHaveBeenCalledWith(undefined);
});
