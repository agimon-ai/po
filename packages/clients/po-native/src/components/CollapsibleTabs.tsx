import { useT } from '@agimon-ai/po-core/native';
import { fontOf } from '@agimon-ai/po-native-components';
import { type ComponentProps, type ReactNode, useCallback, useEffect, useState } from 'react';
import { Pressable, Text, useWindowDimensions, View } from 'react-native';
import Animated, {
  Extrapolation,
  interpolate,
  scrollTo,
  type SharedValue,
  useAnimatedReaction,
  useAnimatedRef,
  useAnimatedScrollHandler,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
} from 'react-native-reanimated';
import { StyleSheet } from 'react-native-unistyles';
import { scheduleOnRN } from 'react-native-worklets';

import { TAB_BAR_CLEARANCE } from './TabBar';

const STRIP_HEIGHT = 52;

/** Unistyles do not reach Reanimated views on web, so animated views take plain layout and hold a themed child. */
const layout = {
  header: { position: 'absolute', left: 0, right: 0 },
  strip: { height: STRIP_HEIGHT, flexGrow: 0 },
  indicator: { position: 'absolute', left: 0, top: (STRIP_HEIGHT - 32) / 2, height: 32 },
} as const;

export interface CollapsibleTab {
  key: string;
  label: string;
  /** Things waiting on the person in this tab. */
  waiting?: number;
  content: ReactNode;
}

export interface CollapsibleTabsProps {
  tabs: readonly CollapsibleTab[];
  /** Scrolls away above the pinned tabs; any height. */
  header: ReactNode;
  /** Status bar height. The header and pinned tabs stay below it. */
  topInset?: number;
  bottomInset?: number;
  /** Receives the offset that clears the header, so the spinner is not drawn behind it. */
  refreshControl?: (progressViewOffset: number) => ComponentProps<typeof Animated.ScrollView>['refreshControl'];
  /** 1 opens the second tab; a fraction freezes a swipe partway for a still. */
  initialPosition?: number;
  initialScroll?: number;
}

interface Box {
  x: number;
  width: number;
}

/** A header that collapses on scroll, a tab strip that pins, and pages that swipe with the indicator following. */
export function CollapsibleTabs({
  tabs,
  header,
  topInset = 0,
  bottomInset = 0,
  refreshControl,
  initialPosition = 0,
  initialScroll = 0,
}: CollapsibleTabsProps) {
  const window = useWindowDimensions();
  const [size, setSize] = useState({ width: window.width, height: window.height });
  const { width } = size;
  const height = Math.max(0, size.height - topInset);
  const still = initialPosition % 1 !== 0;
  const reduced = useReducedMotion();
  const pager = useAnimatedRef<Animated.ScrollView>();
  const position = useSharedValue(initialPosition);
  const active = useSharedValue(Math.round(initialPosition));
  const collapse = useSharedValue(0);
  const [headerHeight, setHeaderHeight] = useState(0);
  const [current, setCurrent] = useState(Math.round(initialPosition));
  const shown = Math.min(current, tabs.length - 1);
  const onPage = useAnimatedScrollHandler(
    {
      onScroll: (event) => {
        position.value = event.contentOffset.x / width;
        const next = Math.round(position.value);
        if (next === active.value) return;
        active.value = next;
        scheduleOnRN(setCurrent, next);
      },
    },
    [position, active, width],
  );
  useEffect(() => {
    if (initialPosition > 0) pager.current?.scrollTo({ x: initialPosition * width, animated: false });
  }, [initialPosition, pager, width]);
  // The assistant can remove the open tab; the pager then rests on the last one left.
  useEffect(() => {
    if (shown === current) return;
    active.value = shown;
    position.value = shown;
    setCurrent(shown);
    pager.current?.scrollTo({ x: shown * width, animated: false });
  }, [shown, current, active, position, pager, width]);
  const select = useCallback(
    (index: number) => pager.current?.scrollTo({ x: index * width, animated: !reduced }),
    [pager, reduced, width],
  );
  const slide = useAnimatedStyle(
    () => ({ transform: [{ translateY: -Math.min(collapse.value, headerHeight) }] }),
    [collapse, headerHeight],
  );
  const fade = useAnimatedStyle(
    () => ({
      opacity:
        headerHeight === 0 ? 1 : interpolate(collapse.value, [0, headerHeight * 0.7], [1, 0], Extrapolation.CLAMP),
    }),
    [collapse, headerHeight],
  );
  const edge = useAnimatedStyle(
    () => ({
      opacity:
        headerHeight === 0
          ? 0
          : interpolate(collapse.value, [headerHeight - 12, headerHeight], [0, 1], Extrapolation.CLAMP),
    }),
    [collapse, headerHeight],
  );
  return (
    <View
      style={[styles.screen, { paddingTop: topInset }]}
      onLayout={(event) => {
        const next = event.nativeEvent.layout;
        setSize((held) =>
          held.width === next.width && held.height === next.height ? held : { width: next.width, height: next.height },
        );
      }}
    >
      <Animated.ScrollView
        ref={pager}
        horizontal
        pagingEnabled={!still}
        onScroll={onPage}
        scrollEventThrottle={16}
        showsHorizontalScrollIndicator={false}
        contentInsetAdjustmentBehavior="never"
      >
        {tabs.map((tab, index) => (
          <Page
            key={tab.key}
            index={index}
            width={width}
            height={height}
            headerHeight={headerHeight}
            bottomInset={bottomInset}
            active={active}
            collapse={collapse}
            hidden={index !== shown}
            initialScroll={index === Math.round(initialPosition) ? initialScroll : 0}
            refreshControl={refreshControl?.(headerHeight + STRIP_HEIGHT)}
          >
            {tab.content}
          </Page>
        ))}
      </Animated.ScrollView>
      <Animated.View style={[layout.header, { top: topInset }, slide]} pointerEvents="box-none">
        <View style={styles.header}>
          <Animated.View
            style={fade}
            onLayout={(event) => setHeaderHeight(Math.round(event.nativeEvent.layout.height))}
          >
            {header}
          </Animated.View>
          <TabStrip tabs={tabs} current={shown} position={position} onSelect={select} />
          <Animated.View style={edge}>
            <View style={styles.edge} />
          </Animated.View>
        </View>
      </Animated.View>
      {/* Covers the collapsing header as it slides up behind the clock. */}
      {topInset > 0 ? <View style={styles.statusBar(topInset)} pointerEvents="none" /> : null}
    </View>
  );
}

function Page({
  index,
  width,
  height,
  headerHeight,
  bottomInset,
  active,
  collapse,
  hidden,
  initialScroll,
  refreshControl,
  children,
}: {
  index: number;
  width: number;
  height: number;
  headerHeight: number;
  bottomInset: number;
  active: SharedValue<number>;
  collapse: SharedValue<number>;
  hidden: boolean;
  initialScroll: number;
  refreshControl: ComponentProps<typeof Animated.ScrollView>['refreshControl'];
  children: ReactNode;
}) {
  const ref = useAnimatedRef<Animated.ScrollView>();
  const offset = useSharedValue(0);
  const onScroll = useAnimatedScrollHandler(
    {
      onScroll: (event) => {
        offset.value = event.contentOffset.y;
        if (active.value === index) collapse.value = Math.min(Math.max(event.contentOffset.y, 0), headerHeight);
      },
    },
    [index, active, collapse, offset, headerHeight],
  );
  // Pages share one header: idle pages follow it, and keep a deeper position once it is fully collapsed.
  useAnimatedReaction(
    () => collapse.value,
    (next) => {
      if (active.value === index) return;
      if (next < headerHeight || offset.value < headerHeight) scrollTo(ref, 0, next, false);
    },
    [index, active, collapse, offset, headerHeight],
  );
  useEffect(() => {
    if (initialScroll > 0 && headerHeight > 0) ref.current?.scrollTo({ y: initialScroll, animated: false });
  }, [initialScroll, headerHeight, ref]);
  return (
    <Animated.ScrollView
      ref={ref}
      onScroll={onScroll}
      scrollEventThrottle={16}
      showsVerticalScrollIndicator={false}
      contentInsetAdjustmentBehavior="never"
      keyboardShouldPersistTaps="handled"
      accessibilityElementsHidden={hidden}
      importantForAccessibility={hidden ? 'no-hide-descendants' : 'auto'}
      refreshControl={refreshControl}
      style={{ width, height }}
      contentContainerStyle={{ minHeight: height + headerHeight }}
    >
      <View style={styles.page(headerHeight, bottomInset)}>{children}</View>
    </Animated.ScrollView>
  );
}

function TabStrip({
  tabs,
  current,
  position,
  onSelect,
}: {
  tabs: readonly CollapsibleTab[];
  current: number;
  position: SharedValue<number>;
  onSelect: (index: number) => void;
}) {
  const t = useT();
  const ref = useAnimatedRef<Animated.ScrollView>();
  const [boxes, setBoxes] = useState<Record<string, Box>>({});
  const stops = tabs.flatMap((tab) => boxes[tab.key] ?? []);
  const measured = stops.length === tabs.length && stops.length > 0;
  const xs = stops.map((box) => box.x);
  const widths = stops.map((box) => box.width);
  const indicator = useAnimatedStyle(() => {
    if (!measured) return { opacity: 0, width: 0, transform: [{ translateX: 0 }] };
    if (xs.length === 1) return { opacity: 1, width: widths[0]!, transform: [{ translateX: xs[0]! }] };
    const range = xs.map((_, index) => index);
    return {
      opacity: 1,
      width: interpolate(position.value, range, widths, Extrapolation.CLAMP),
      transform: [{ translateX: interpolate(position.value, range, xs, Extrapolation.CLAMP) }],
    };
  }, [measured, xs.join(), widths.join(), position]);
  const box = boxes[tabs[current]?.key ?? ''];
  useEffect(() => {
    if (box) ref.current?.scrollTo({ x: Math.max(0, box.x - 64), animated: false });
  }, [box, ref]);
  return (
    <Animated.ScrollView
      ref={ref}
      horizontal
      showsHorizontalScrollIndicator={false}
      contentInsetAdjustmentBehavior="never"
      accessibilityRole="tablist"
      style={layout.strip}
    >
      <View style={styles.stripContent}>
        <Animated.View style={[layout.indicator, indicator]}>
          <View style={styles.indicator} />
        </Animated.View>
        {tabs.map((tab, index) => (
          <Pressable
            key={tab.key}
            accessibilityRole="tab"
            accessibilityState={{ selected: index === current }}
            accessibilityLabel={
              tab.waiting
                ? t('native.tabBar.waiting', '{label}, {count} waiting', {
                    label: tab.label,
                    count: String(tab.waiting),
                  })
                : tab.label
            }
            onPress={() => onSelect(index)}
            onLayout={(event) => {
              const { x, width } = event.nativeEvent.layout;
              setBoxes((held) =>
                held[tab.key]?.x === x && held[tab.key]?.width === width ? held : { ...held, [tab.key]: { x, width } },
              );
            }}
            style={styles.tab}
          >
            <Text style={styles.tabLabel(index === current)}>{tab.label}</Text>
            {tab.waiting ? <Text style={styles.tabCount}>{String(tab.waiting)}</Text> : null}
          </Pressable>
        ))}
      </View>
    </Animated.ScrollView>
  );
}

const styles = StyleSheet.create((theme) => {
  const sans = fontOf(theme.fontFamily.sans);
  return {
    screen: { flex: 1, backgroundColor: theme.colors.bg },
    page: (headerHeight: number, bottomInset: number) => ({
      paddingTop: headerHeight + STRIP_HEIGHT + theme.spacing(3),
      paddingHorizontal: theme.spacing(4),
      paddingBottom: bottomInset + TAB_BAR_CLEARANCE,
      gap: theme.spacing(3),
    }),
    header: { backgroundColor: theme.colors.bg },
    statusBar: (height: number) => ({
      position: 'absolute',
      top: 0,
      left: 0,
      right: 0,
      height,
      backgroundColor: theme.colors.bg,
    }),
    stripContent: {
      height: STRIP_HEIGHT,
      flexDirection: 'row',
      alignItems: 'center',
      paddingHorizontal: theme.spacing(3),
    },
    indicator: { flex: 1, borderRadius: 16, backgroundColor: theme.colors['tint-green'] },
    tab: {
      height: 44,
      flexDirection: 'row',
      alignItems: 'center',
      gap: theme.spacing(1.5),
      paddingHorizontal: theme.spacing(3.5),
    },
    tabLabel: (on: boolean) => ({
      fontFamily: sans,
      fontSize: theme.fontSize.base,
      fontWeight: on ? theme.fontWeight.semibold : theme.fontWeight.medium,
      color: on ? theme.colors.green : theme.colors.dim,
    }),
    tabCount: {
      fontFamily: sans,
      fontSize: theme.fontSize.xs,
      fontWeight: theme.fontWeight.semibold,
      color: theme.colors.magenta,
    },
    edge: { height: StyleSheet.hairlineWidth, backgroundColor: theme.colors['border-soft'] },
  };
});
