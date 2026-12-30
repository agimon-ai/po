import { useT } from '@agimon-ai/po-core/native';
import { useInsideSheet } from '@agimon-ai/po-native-components/shell';
import { useBottomSheetScrollableCreator } from '@gorhom/bottom-sheet';
import { FlashList, type FlashListRef, type ViewToken } from '@shopify/flash-list';
import { type ReactElement, type ReactNode, type Ref, useCallback, useImperativeHandle, useRef, useState } from 'react';
import {
  type LayoutChangeEvent,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  Platform,
  Pressable,
  type StyleProp,
  Text,
  View,
  type ViewStyle,
} from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { ChevronDownIcon, ChevronRightIcon } from '../icons/icons';
import { fontOf } from '../lib/fonts';
import { Button } from './Button';
/*
 * A virtualised list on FlashList: sessions, devices, a transcript. Rows
 * recycle, separators are hairlines, and a chat list can start at the bottom
 * and stay pinned there as rows arrive. The public props are this package's
 * own, so FlashList's types never reach a caller.
 */

const MIN_ROW_HEIGHT = 44;
const DISABLED_OPACITY = 0.4;
/** How close to the bottom a reader must be for a new row to keep the list pinned, as a fraction of the visible height. */
const PIN_THRESHOLD = 0.1;
/** How far above the bottom, in visible heights, a chat reader must scroll before the jump-to-latest button shows. */
const JUMP_THRESHOLD = 1;
/** How close to the top (in pt) fires `onStartReached`. */
const START_THRESHOLD = 200;
/** How many older pages the list asks for on its own, per load cycle, while the rows do not fill the view. */
export const MAX_AUTO_FILL_PAGES = 4;

/** Where a chat reader sits against the bottom: at the tail, a little above it, or more than one view up. */
export type ListBottomPosition = 'tail' | 'near' | 'away';

/** What the jump-to-latest control says. The caller derives it; the list only draws it. */
export type ListCatchUp =
  | { kind: 'live' }
  | { kind: 'unread'; count: number }
  | { kind: 'streaming' }
  | { kind: 'detached'; fresh: boolean }
  | { kind: 'away' };

export interface ListHandle {
  scrollToIndex: (options: {
    index: number;
    animated?: boolean;
    viewPosition?: number;
    viewOffset?: number;
  }) => Promise<void>;
  scrollToEnd: (options?: { animated?: boolean }) => void;
  /** Refresh visibility after viewport changes such as keyboard resizing. */
  recomputeViewableItems: () => void;
}

export interface ListProps<T> {
  ref?: Ref<ListHandle>;
  /** Subscribe from mount. Rows describe current data, not recycled views. */
  onViewableItemsChanged?: (rows: readonly { item: T; index: number; key: string }[]) => void;
  data: readonly T[];
  renderItem: (item: T, index: number) => ReactElement | null;
  /** A stable key per row; FlashList recycles views by it. */
  keyExtractor: (item: T, index: number) => string;
  /**
   * A chat list: render from the bottom and keep the newest row in view as
   * rows arrive, while the reader is near the bottom.
   */
  startAtBottom?: boolean;
  /** Hairline separators between rows. On by default. */
  separators?: boolean;
  /** Shown when `data` is empty. */
  empty?: ReactNode;
  header?: ReactNode;
  footer?: ReactNode;
  onStartReached?: () => void;
  /** An older page is loading, so the list neither auto-fills nor fires the top edge again. */
  loadingStart?: boolean;
  /** The older edge failed or is offline; the list waits for an explicit retry instead of auto-filling. */
  startBlocked?: boolean;
  onEndReached?: () => void;
  /** Keeps the jump-to-latest button visible when newer pages exist past the loaded window. */
  hasNewer?: boolean;
  /**
   * Called when the reader taps jump-to-latest. Return true when the caller scrolls once its own data is ready
   * (for example, after the latest page commits); otherwise the list scrolls to the end at once.
   */
  onJumpToLatest?: () => boolean | void;
  /** Draws the jump control as a catch-up cue. Without it the list shows its plain icon button. */
  catchUp?: ListCatchUp;
  /** Reports the reader's position against the bottom as it changes, for chat lists. */
  onBottomPositionChange?: (position: ListBottomPosition) => void;
  /** Jump without animation, for readers who asked the system to reduce motion. */
  reducedMotion?: boolean;
  accessibilityLabel?: string;
  /** The list's frame; give it a height or a flex parent, since a virtualised list needs bounds. */
  style?: StyleProp<ViewStyle>;
  /** Padding around the rows. */
  contentPadding?: number;
}

function Separator() {
  return <View style={styles.separator} />;
}

export function List<T>({
  ref,
  onViewableItemsChanged,
  data,
  renderItem,
  keyExtractor,
  startAtBottom = false,
  separators = true,
  empty,
  header,
  footer,
  onStartReached,
  loadingStart = false,
  startBlocked = false,
  onEndReached,
  hasNewer = false,
  onJumpToLatest,
  catchUp,
  onBottomPositionChange,
  reducedMotion = false,
  accessibilityLabel,
  style,
  contentPadding,
}: ListProps<T>) {
  const renderRow = useCallback(({ item, index }: { item: T; index: number }) => renderItem(item, index), [renderItem]);
  const listRef = useRef<FlashListRef<T>>(null);
  useImperativeHandle(
    ref,
    () => ({
      async scrollToIndex(options) {
        const { index } = options;
        if (!Number.isInteger(index) || index < 0 || index >= data.length) return;
        await listRef.current?.scrollToIndex(options);
      },
      scrollToEnd: (options) => listRef.current?.scrollToEnd(options),
      recomputeViewableItems: () => listRef.current?.recomputeViewableItems(),
    }),
    [data.length],
  );
  const reportVisible = useCallback(
    ({ viewableItems }: { viewableItems: ViewToken<T>[] }) => {
      onViewableItemsChanged?.(
        viewableItems.flatMap(({ index, key, isViewable }) => {
          if (!isViewable || index === null || index < 0 || index >= data.length) return [];
          const item = data[index]!;
          return keyExtractor(item, index) === key ? [{ item, index, key }] : [];
        }),
      );
    },
    [data, keyExtractor, onViewableItemsChanged],
  );
  const [awayFromBottom, setAwayFromBottom] = useState(false);
  const bottomPositionRef = useRef<ListBottomPosition>('tail');
  const userScrollingRef = useRef(false);
  const startEdgeArmedRef = useRef(true);
  const lastOffsetYRef = useRef<number | null>(null);
  const contentHeightRef = useRef<number | null>(null);
  const viewportHeightRef = useRef<number | null>(null);
  const autoFillsRef = useRef(0);
  // Inside a sheet the rows scroll through Gorhom, so a drag on them scrolls instead of moving the sheet.
  const sheetScroll = useBottomSheetScrollableCreator();
  const insideSheet = useInsideSheet();
  const onScrollBeginDrag = useCallback(() => {
    userScrollingRef.current = true;
    // A new gesture starts a new load cycle for viewport fill.
    autoFillsRef.current = 0;
    if (lastOffsetYRef.current !== null && lastOffsetYRef.current <= START_THRESHOLD) {
      startEdgeArmedRef.current = true;
    }
  }, []);
  const onScrollEndDrag = useCallback(() => {
    userScrollingRef.current = false;
  }, []);
  const onMomentumScrollBegin = useCallback(() => {
    userScrollingRef.current = true;
  }, []);
  const onMomentumScrollEnd = useCallback(() => {
    userScrollingRef.current = false;
  }, []);
  const onScroll = useCallback(
    ({ nativeEvent }: NativeSyntheticEvent<NativeScrollEvent>) => {
      const { contentOffset, contentSize, layoutMeasurement } = nativeEvent;
      const previousY = lastOffsetYRef.current;
      lastOffsetYRef.current = contentOffset.y;
      if (startAtBottom) {
        const distance = contentSize.height - layoutMeasurement.height - contentOffset.y;
        const away = distance > layoutMeasurement.height * JUMP_THRESHOLD;
        setAwayFromBottom(away);
        const position: ListBottomPosition = away
          ? 'away'
          : distance <= layoutMeasurement.height * PIN_THRESHOLD
            ? 'tail'
            : 'near';
        if (position !== bottomPositionRef.current) {
          bottomPositionRef.current = position;
          onBottomPositionChange?.(position);
        }
      }
      if (contentOffset.y > START_THRESHOLD) {
        startEdgeArmedRef.current = true;
      } else if (
        onStartReached &&
        userScrollingRef.current &&
        !loadingStart &&
        startEdgeArmedRef.current &&
        (previousY === null || contentOffset.y < previousY)
      ) {
        startEdgeArmedRef.current = false;
        onStartReached();
      }
    },
    [startAtBottom, onStartReached, loadingStart, onBottomPositionChange],
  );
  // Rows shorter than the view never scroll, so the top edge would never fire: ask for older pages, at most
  // MAX_AUTO_FILL_PAGES per load cycle, and only while no page is loading and the edge has not failed or gone offline.
  const fillViewport = () => {
    const content = contentHeightRef.current;
    const viewport = viewportHeightRef.current;
    if (!onStartReached || loadingStart || startBlocked || content === null || viewport === null) return;
    if (content > viewport + START_THRESHOLD || autoFillsRef.current >= MAX_AUTO_FILL_PAGES) return;
    autoFillsRef.current += 1;
    onStartReached();
  };
  const onContentSizeChange = (_width: number, height: number) => {
    const previous = contentHeightRef.current;
    contentHeightRef.current = height;
    // A prepend landed: re-arm the top edge so a reader still near the top can page again without leaving it first.
    if (previous !== null && height > previous && !loadingStart) startEdgeArmedRef.current = true;
    fillViewport();
  };
  const onLayout = ({ nativeEvent }: LayoutChangeEvent) => {
    viewportHeightRef.current = nativeEvent.layout.height;
    fillViewport();
  };
  const trackScroll = startAtBottom || onStartReached !== undefined;
  return (
    <View style={[styles.frame, style]} accessibilityLabel={accessibilityLabel}>
      <FlashList
        ref={listRef}
        onViewableItemsChanged={onViewableItemsChanged ? reportVisible : undefined}
        renderScrollComponent={insideSheet ? sheetScroll : undefined}
        onScroll={trackScroll ? onScroll : undefined}
        onContentSizeChange={onStartReached ? onContentSizeChange : undefined}
        onLayout={onStartReached ? onLayout : undefined}
        onScrollBeginDrag={onStartReached ? onScrollBeginDrag : undefined}
        onScrollEndDrag={onStartReached ? onScrollEndDrag : undefined}
        onMomentumScrollBegin={onStartReached ? onMomentumScrollBegin : undefined}
        onMomentumScrollEnd={onStartReached ? onMomentumScrollEnd : undefined}
        scrollEventThrottle={trackScroll ? 100 : undefined}
        data={data}
        renderItem={renderRow}
        keyExtractor={keyExtractor}
        ItemSeparatorComponent={separators ? Separator : null}
        ListEmptyComponent={empty === undefined ? null : <>{empty}</>}
        ListHeaderComponent={header === undefined ? null : <>{header}</>}
        ListFooterComponent={footer === undefined ? null : <>{footer}</>}
        onEndReached={onEndReached}
        // Dragging the rows pulls the keyboard down with the finger, as in Messages.
        keyboardDismissMode={Platform.OS === 'ios' ? 'interactive' : 'on-drag'}
        // A chat's rows are mostly pressable (long-press bubbles, tool groups), so any tap there hides the keyboard
        // first, as in Messages; other lists let a tap on a row land.
        keyboardShouldPersistTaps={startAtBottom ? 'never' : 'handled'}
        // Lets UIKit inset the rows under a translucent or large-title header instead of drawing beneath it.
        contentInsetAdjustmentBehavior="automatic"
        contentContainerStyle={contentPadding === undefined ? undefined : { padding: contentPadding }}
        maintainVisibleContentPosition={
          startAtBottom ? { startRenderingFromBottom: true, autoscrollToBottomThreshold: PIN_THRESHOLD } : undefined
        }
      />
      {startAtBottom ? (
        <JumpToLatest
          cue={catchUp ?? (awayFromBottom || hasNewer ? { kind: 'away' } : { kind: 'live' })}
          onPress={() => {
            if (onJumpToLatest?.() === true) return;
            listRef.current?.scrollToEnd({ animated: !reducedMotion });
          }}
        />
      ) : null}
    </View>
  );
}

/** The chat jump control: a 44pt pill naming what is below, or a compact icon when nothing new is. */
function JumpToLatest({ cue, onPress }: { cue: ListCatchUp; onPress: () => void }) {
  const t = useT();
  if (cue.kind === 'live') return null;
  const jump = t('nativeComponents.list.jumpToLatest', 'Jump to latest');
  if (cue.kind === 'away') {
    return (
      <Button variant="subtle" size="icon-md" accessibilityLabel={jump} onPress={onPress} style={styles.jump}>
        <ChevronDownIcon size={18} />
      </Button>
    );
  }
  const fresh = cue.kind !== 'detached' || cue.fresh;
  const label =
    cue.kind === 'unread'
      ? cue.count === 1
        ? t('nativeComponents.list.oneNewMessage', '1 new message')
        : t('nativeComponents.list.newMessages', '{n} new messages', { n: cue.count })
      : cue.kind === 'streaming'
        ? t('nativeComponents.list.working', 'Po is working · Jump to latest')
        : cue.fresh
          ? t('nativeComponents.list.detachedNew', 'New messages · Jump to latest')
          : jump;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      onPress={onPress}
      style={({ pressed }) => [styles.jump, styles.pill, pressed && styles.pressed]}
    >
      <ChevronDownIcon size={16} />
      {cue.kind === 'unread' ? (
        <View style={styles.badge}>
          <Text style={styles.badgeText}>{t('nativeComponents.list.newCount', '{n} new', { n: cue.count })}</Text>
        </View>
      ) : (
        <>
          {cue.kind === 'detached' ? <Text style={styles.pillText}>{jump}</Text> : null}
          {fresh ? <View style={styles.freshDot} /> : null}
        </>
      )}
    </Pressable>
  );
}

export interface ListRowProps {
  title: ReactNode;
  /** A second, quieter line under the title. */
  description?: ReactNode;
  /** Before the text: a Dot, an icon. */
  leading?: ReactNode;
  /** After the text: a Badge, a ghost button, a count. */
  trailing?: ReactNode;
  /** Selected rows sit on a green tint. */
  selected?: boolean;
  disabled?: boolean;
  onPress?: () => void;
  /** The iOS disclosure chevron. Defaults to on for a pressable row on iOS, where rows that navigate wear one. */
  disclosure?: boolean;
  accessibilityLabel?: string;
  style?: StyleProp<ViewStyle>;
}

/** One list row: 44pt tall, optional leading and trailing slots, pressable when it navigates. */
export function ListRow({
  title,
  description,
  leading,
  trailing,
  selected = false,
  disabled = false,
  onPress,
  disclosure,
  accessibilityLabel,
  style,
}: ListRowProps) {
  const chevron = disclosure ?? (onPress !== undefined && Platform.OS === 'ios');
  const content = (
    <>
      {leading}
      <View style={styles.text}>
        {typeof title === 'string' ? (
          <Text numberOfLines={1} style={[styles.title, selected && styles.titleSelected]}>
            {title}
          </Text>
        ) : (
          title
        )}
        {typeof description === 'string' ? (
          <Text numberOfLines={2} style={styles.description}>
            {description}
          </Text>
        ) : (
          description
        )}
      </View>
      {trailing}
      {chevron ? <ChevronRightIcon size={14} color="faint" /> : null}
    </>
  );
  if (onPress === undefined) {
    return (
      <View
        accessibilityLabel={accessibilityLabel}
        accessibilityState={{ selected, disabled }}
        style={[styles.row, selected && styles.selected, disabled && styles.disabled, style]}
      >
        {content}
      </View>
    );
  }
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={{ selected, disabled }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [
        styles.row,
        selected && styles.selected,
        pressed && styles.pressed,
        disabled && styles.disabled,
        style,
      ]}
    >
      {content}
    </Pressable>
  );
}

const styles = StyleSheet.create((theme) => ({
  frame: { flex: 1, minHeight: 0 },
  jump: {
    position: 'absolute',
    bottom: theme.spacing(3),
    alignSelf: 'center',
    borderRadius: theme.borderRadius.full,
    borderColor: theme.colors.border,
  },
  pill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: theme.spacing(2),
    minHeight: MIN_ROW_HEIGHT,
    minWidth: MIN_ROW_HEIGHT,
    justifyContent: 'center',
    paddingHorizontal: theme.spacing(3),
    borderWidth: StyleSheet.hairlineWidth,
    backgroundColor: theme.colors.panel,
  },
  pillText: {
    color: theme.colors.hi,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.medium,
  },
  badge: {
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors['tint-green'],
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: theme.colors['edge-green'],
    paddingHorizontal: theme.spacing(2),
    paddingVertical: theme.spacing(0.5),
  },
  badgeText: {
    color: theme.colors.green,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.xs,
    fontWeight: theme.fontWeight.semibold,
  },
  freshDot: {
    width: theme.spacing(2),
    height: theme.spacing(2),
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.green,
  },
  separator: {
    height: StyleSheet.hairlineWidth,
    marginLeft: theme.spacing(4),
    backgroundColor: theme.colors['border-soft'],
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: theme.spacing(3),
    minHeight: MIN_ROW_HEIGHT,
    paddingHorizontal: theme.spacing(4),
    paddingVertical: theme.spacing(2),
  },
  selected: { backgroundColor: theme.colors['tint-green'] },
  pressed: { backgroundColor: theme.colors.panel },
  disabled: { opacity: DISABLED_OPACITY },
  text: { flex: 1, minWidth: 0, gap: theme.spacing(0.5) },
  title: {
    color: theme.colors.hi,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
    fontWeight: theme.fontWeight.medium,
  },
  titleSelected: { color: theme.colors.green, fontWeight: theme.fontWeight.semibold },
  description: {
    color: theme.colors.faint,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
  },
}));
