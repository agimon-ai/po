import { readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it, vi } from 'vitest';

// ponytail: List.tsx imports react-native, which this node suite cannot load, so the
// check reads the constant from source. Render List under a native test env to replace it.
const source = readFileSync(path.resolve(import.meta.dirname, '../src/components/List.tsx'), 'utf8');

describe('List', () => {
  it('passes FlashList a pin threshold as a fraction of the viewport, not points', () => {
    const threshold = Number(/const PIN_THRESHOLD = ([\d.]+);/.exec(source)?.[1]);
    expect(threshold).toBeGreaterThan(0);
    expect(threshold).toBeLessThan(1);
  });

  it('lets UIKit inset rows under a large-title header', () => {
    expect(source).toContain('contentInsetAdjustmentBehavior="automatic"');
  });

  it('gates onStartReached behind user scroll gestures and threshold rearming', () => {
    expect(source).toContain('onScrollBeginDrag');
    expect(source).toContain('onMomentumScrollBegin');
    expect(source).toContain('startEdgeArmedRef');
    expect(source).toContain('userScrollingRef');
  });
});

vi.mock('react', async (original) => ({
  ...(await original<typeof import('react')>()),
  useCallback: (fn: unknown) => fn,
  useState: (value: unknown) => [value, vi.fn()],
  useRef: (current: unknown) => ({ current }),
  useImperativeHandle: (ref: { current: unknown } | undefined, create: () => unknown) => {
    if (ref) ref.current = create();
  },
}));
vi.mock('@agimon-ai/po-core/native', () => ({ useT: () => vi.fn() }));
vi.mock('@agimon-ai/po-native-components/shell', () => ({ useInsideSheet: () => false }));
vi.mock('@gorhom/bottom-sheet', () => ({ useBottomSheetScrollableCreator: () => undefined }));
vi.mock('@shopify/flash-list', () => ({ FlashList: 'flash' }));
vi.mock('react-native', () => ({ View: 'view', Text: 'text', Pressable: 'pressable', Platform: { OS: 'ios' } }));
vi.mock('react-native-unistyles', () => ({ StyleSheet: { create: () => ({}) } }));
vi.mock('../src/components/Button', () => ({ Button: 'button' }));
vi.mock('../src/icons/icons', () => ({ ChevronDownIcon: 'chevron' }));
vi.mock('../src/lib/fonts', () => ({ fontOf: () => '' }));

import { List, type ListHandle } from '../src/components/List';

it('opts in to current visible rows and ignores stale tokens and invalid index targets', async () => {
  const props = { data: ['now'], keyExtractor: (item: string) => item, renderItem: () => null };
  expect(List(props).props.children[0].props.onViewableItemsChanged).toBeUndefined();
  const ref: { current: ListHandle | null } = { current: null };
  const report = vi.fn();
  const flash = List({ ...props, ref, onViewableItemsChanged: report }).props.children[0].props;
  const native = { scrollToIndex: vi.fn(), scrollToEnd: vi.fn(), recomputeViewableItems: vi.fn() };
  flash.ref.current = native;
  const row = { key: 'now', index: 0, isViewable: true, item: 'stale' };
  flash.onViewableItemsChanged({
    viewableItems: [row, { ...row, index: null }, { ...row, key: 'old' }, { ...row, isViewable: false }],
  });
  expect(report).toHaveBeenCalledWith([{ key: 'now', index: 0, item: 'now' }]);
  for (const index of [-1, 0.5, 1, 0]) await ref.current?.scrollToIndex({ index, viewPosition: 0.5 });
  expect(native.scrollToIndex.mock.calls).toEqual([[{ index: 0, viewPosition: 0.5 }]]);
  ref.current?.scrollToEnd({ animated: true });
  ref.current?.recomputeViewableItems();
  expect(native.scrollToEnd).toHaveBeenCalledWith({ animated: true });
  expect(native.recomputeViewableItems).toHaveBeenCalledOnce();
});

it('draws the catch-up pill from presentation props and lets the caller defer the jump', () => {
  const props = { data: ['a'], keyExtractor: (item: string) => item, renderItem: () => null, startAtBottom: true };
  const jumpOf = (extra: Record<string, unknown>) => {
    const element = List({ ...props, ...extra }).props.children[1];
    return element.type(element.props);
  };
  expect(jumpOf({ catchUp: { kind: 'live' } })).toBeNull();
  expect(jumpOf({ catchUp: { kind: 'away' } }).props.size).toBe('icon-md');
  const unread = jumpOf({ catchUp: { kind: 'unread', count: 3 } });
  expect(unread.props.accessibilityRole).toBe('button');
  expect(unread.props.children[1]).not.toBeNull();
  const detached = jumpOf({ catchUp: { kind: 'detached', fresh: true } });
  expect(detached.props.children[1].props.children[1]).not.toBeNull();
  expect(jumpOf({ catchUp: { kind: 'detached', fresh: false } }).props.children[1].props.children[1]).toBeNull();

  const scrollToEnd = vi.fn();
  const press = (extra: Record<string, unknown>) => {
    const tree = List({ ...props, ...extra });
    tree.props.children[0].props.ref.current = { scrollToEnd };
    tree.props.children[1].props.onPress();
  };
  press({ catchUp: { kind: 'detached', fresh: false }, onJumpToLatest: () => true });
  expect(scrollToEnd).not.toHaveBeenCalled();
  press({ catchUp: { kind: 'away' }, reducedMotion: true });
  expect(scrollToEnd).toHaveBeenLastCalledWith({ animated: false });
  press({ catchUp: { kind: 'away' } });
  expect(scrollToEnd).toHaveBeenLastCalledWith({ animated: true });
});

it('reports the reader position against the bottom only when it changes', () => {
  const report = vi.fn();
  const flash = List({
    data: ['a'],
    keyExtractor: (item: string) => item,
    renderItem: () => null,
    startAtBottom: true,
    onBottomPositionChange: report,
  }).props.children[0].props;
  const scroll = (y: number) =>
    flash.onScroll({
      nativeEvent: { contentOffset: { y }, contentSize: { height: 2000 }, layoutMeasurement: { height: 500 } },
    });
  scroll(1500);
  expect(report).not.toHaveBeenCalled();
  scroll(1200);
  expect(report).toHaveBeenLastCalledWith('near');
  scroll(100);
  expect(report).toHaveBeenLastCalledWith('away');
  scroll(1500);
  expect(report).toHaveBeenLastCalledWith('tail');
});

it('fills a short viewport with at most four older pages and waits while loading, failed or offline', () => {
  const props = { data: ['a'], keyExtractor: (item: string) => item, renderItem: () => null, startAtBottom: true };
  const flashOf = (extra: Record<string, unknown>) => List({ ...props, ...extra }).props.children[0].props;
  const older = vi.fn();
  const flash = flashOf({ onStartReached: older });
  flash.onLayout({ nativeEvent: { layout: { height: 800 } } });
  for (let height = 100; height <= 700; height += 100) flash.onContentSizeChange(0, height);
  expect(older).toHaveBeenCalledTimes(4);
  // A full viewport asks for nothing more.
  const full = vi.fn();
  const filled = flashOf({ onStartReached: full });
  filled.onLayout({ nativeEvent: { layout: { height: 800 } } });
  filled.onContentSizeChange(0, 2000);
  expect(full).not.toHaveBeenCalled();
  for (const blocked of [{ loadingStart: true }, { startBlocked: true }]) {
    const waiting = vi.fn();
    const held = flashOf({ onStartReached: waiting, ...blocked });
    held.onLayout({ nativeEvent: { layout: { height: 800 } } });
    held.onContentSizeChange(0, 100);
    expect(waiting).not.toHaveBeenCalled();
  }
});

it('re-arms the top edge when a prepend lands while the reader is still near the top', () => {
  const older = vi.fn();
  const flash = List({
    data: ['a'],
    keyExtractor: (item: string) => item,
    renderItem: () => null,
    startAtBottom: true,
    onStartReached: older,
  }).props.children[0].props;
  const scroll = (y: number) =>
    flash.onScroll({
      nativeEvent: {
        contentOffset: { y },
        contentSize: { height: 5000 },
        layoutMeasurement: { height: 800 },
      },
    });
  flash.onLayout({ nativeEvent: { layout: { height: 800 } } });
  flash.onContentSizeChange(0, 5000);
  scroll(150);
  flash.onScrollBeginDrag();
  scroll(100);
  expect(older).toHaveBeenCalledTimes(1);
  scroll(50);
  expect(older).toHaveBeenCalledTimes(1);
  // The page lands (content grows) without the reader leaving the top: the next upward scroll pages again.
  flash.onContentSizeChange(0, 5400);
  scroll(40);
  expect(older).toHaveBeenCalledTimes(2);
});
