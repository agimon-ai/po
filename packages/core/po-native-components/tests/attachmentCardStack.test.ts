/// <reference lib="dom" />
// @vitest-environment jsdom
import { act, createElement, type ReactNode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

type Props = { children?: ReactNode; onPress?: () => void; accessibilityLabel?: string; style?: unknown };
const mocked = vi.hoisted(() => ({
  pan: undefined as
    | undefined
    | (Record<string, (event: { translationX: number; velocityX: number }) => void> & Record<string, unknown>),
  reduced: false,
  tick: vi.fn(),
  spring: vi.fn((value: number) => value),
}));
vi.mock('react-native', () => {
  const Host = ({ children }: Props) => createElement('div', null, children);
  return {
    View: (props: Props & Record<string, unknown>) =>
      createElement('div', { 'data-height': JSON.stringify(props.style ?? null) }, props.children),
    Image: () => createElement('img'),
    Text: ({ children }: Props) => createElement('span', null, children),
    Pressable: ({ children, onPress, accessibilityLabel }: Props) =>
      createElement('button', { onClick: onPress, 'aria-label': accessibilityLabel }, children),
    AccessibilityInfo: {
      isReduceMotionEnabled: () => Promise.resolve(mocked.reduced),
      addEventListener: () => ({ remove: () => undefined }),
    },
    Host,
  };
});
vi.mock('react-native-unistyles', () => ({
  StyleSheet: {
    create: () =>
      new Proxy(
        {},
        {
          get: (_, key) =>
            key === 'fan' ? (left: number, right: number, depth: number) => ({ fan: [left, right, depth] }) : {},
        },
      ),
  },
}));
vi.mock('react-native-gesture-handler', () => ({
  usePanGesture: (config: typeof mocked.pan) => {
    mocked.pan = config;
    return config;
  },
  GestureDetector: ({ children }: Props) => children,
}));
vi.mock('react-native-reanimated', () => ({
  default: { View: ({ children }: Props) => createElement('div', null, children) },
  useSharedValue: (value: number) => ({ value }),
  useAnimatedStyle: (fn: () => unknown) => fn(),
  withSpring: mocked.spring,
}));
vi.mock('@agimon-ai/po-core/native', () => ({
  useT: () => (_key: string, fallback: string, values?: Record<string, string | number>) =>
    fallback.replace(/\{(\w+)\}/g, (_, name: string) => String(values?.[name] ?? '')),
}));
vi.mock('../src/lib/haptics', () => ({ selectionTick: mocked.tick }));
vi.mock('../src/icons/icons', () => ({
  AlertIcon: () => null,
  FileIcon: () => null,
  ImageIcon: () => null,
  NoteIcon: () => null,
  RefreshIcon: () => null,
}));

import {
  ATTACHMENT_STACK_ACTIVE_OFFSET_X,
  ATTACHMENT_STACK_FAIL_OFFSET_Y,
  ATTACHMENT_STACK_HEIGHT,
  type AttachmentCard,
  AttachmentCardStack,
  attachmentStackHeight,
  settleIndex,
} from '../src/components/AttachmentCardStack';

const domClient = 'react-dom/client';
const { createRoot }: { createRoot(container: Element): { render(children: ReactNode): void; unmount(): void } } =
  await import(domClient);
let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.clearAllMocks();
  mocked.reduced = false;
  container = document.createElement('div');
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
});

const cards = (statuses: AttachmentCard['status'][]): AttachmentCard[] =>
  statuses.map((status, i) => ({
    id: String(i),
    kind: 'file',
    title: `card ${i}`,
    status,
    onOpen: vi.fn(),
    onRetry: vi.fn(),
  }));

it('settles a released swipe one card at a time and clamps at the ends', () => {
  expect(settleIndex(0, 3, -80, 0)).toBe(1);
  expect(settleIndex(1, 3, 80, 0)).toBe(0);
  expect(settleIndex(0, 3, 80, 0)).toBe(0);
  expect(settleIndex(2, 3, -80, 0)).toBe(2);
  expect(settleIndex(1, 3, -10, -900)).toBe(2);
  expect(settleIndex(1, 3, -20, 0)).toBe(1);
  expect(settleIndex(0, 1, -200, -2000)).toBe(0);
});

it('claims horizontal Pan inside its bounds and fails on vertical travel', async () => {
  const outside = { handlerTag: 7 };
  await act(async () =>
    root.render(createElement(AttachmentCardStack, { cards: cards(['ready', 'ready']), block: outside as never })),
  );
  expect(ATTACHMENT_STACK_HEIGHT).toBe(168);
  expect(mocked.pan!.activeOffsetX).toEqual(ATTACHMENT_STACK_ACTIVE_OFFSET_X);
  expect(mocked.pan!.failOffsetY).toEqual(ATTACHMENT_STACK_FAIL_OFFSET_Y);
  expect(ATTACHMENT_STACK_ACTIVE_OFFSET_X).toEqual([-12, 12]);
  expect(ATTACHMENT_STACK_FAIL_OFFSET_Y).toEqual([-8, 8]);
  expect(mocked.pan!.block).toBe(outside);
  expect(mocked.pan!.enabled).toBe(true);
});

it('keeps the same fixed frame height in every state, including expired', async () => {
  for (const status of ['loading', 'ready', 'error', 'expired'] as const) {
    await act(async () => root.render(createElement(AttachmentCardStack, { cards: cards([status]) })));
    expect(container.innerHTML).toContain('{&quot;height&quot;:96}');
    const image = { id: 'i', kind: 'image', title: 'shot', status, thumbnailUrl: 'data:,' };
    expect(attachmentStackHeight([image])).toBe(168);
  }
  expect(container.textContent).toContain('No longer available');
  expect(mocked.pan!.enabled).toBe(false);
});

it('fans later cards to the right, and earlier ones to the left at the end', async () => {
  const list = cards(['ready', 'ready', 'ready']);
  const fans = () => [...container.innerHTML.matchAll(/&quot;fan&quot;:\[([\d,]+)\]/g)].map((match) => match[1]);
  await act(async () => root.render(createElement(AttachmentCardStack, { cards: list, index: 0 })));
  expect(fans()).toEqual(['2,0,2', '1,1,1', '0,2,0']);
  expect(container.textContent).toContain('1 of 3');
  await act(async () => root.render(createElement(AttachmentCardStack, { cards: list, index: 2 })));
  expect(fans()).toEqual(['0,2,2', '1,1,1', '2,0,0']);
  await act(async () => root.render(createElement(AttachmentCardStack, { cards: cards(['ready']) })));
  expect(container.textContent).not.toContain('1 of 1');
});

it('swipes forward with a spring and a selection tick, and opens or retries the front card', async () => {
  const list = cards(['ready', 'error']);
  const onIndexChange = vi.fn();
  await act(async () => root.render(createElement(AttachmentCardStack, { cards: list, onIndexChange })));
  container.querySelector<HTMLButtonElement>('button[aria-label="Open card 0"]')!.click();
  expect(list[0]!.onOpen).toHaveBeenCalledOnce();
  await act(async () => mocked.pan!.onDeactivate!({ translationX: -120, velocityX: 0 }));
  expect(onIndexChange).toHaveBeenCalledWith(1);
  expect(mocked.tick).toHaveBeenCalledOnce();
  expect(mocked.spring).toHaveBeenCalled();
  container.querySelector<HTMLButtonElement>('button[aria-label="Retry"]')!.click();
  expect(list[1]!.onRetry).toHaveBeenCalledOnce();
});

it('skips the spring under Reduce Motion', async () => {
  mocked.reduced = true;
  await act(async () => root.render(createElement(AttachmentCardStack, { cards: cards(['ready', 'ready']) })));
  await act(async () => mocked.pan!.onDeactivate!({ translationX: -120, velocityX: 0 }));
  expect(mocked.spring).not.toHaveBeenCalled();
});
