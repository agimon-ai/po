import { createContext, type ReactNode, useContext, useMemo } from 'react';
import { Pressable, ScrollView, type StyleProp, Text, View, type ViewProps, type ViewStyle } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { fontOf } from '../lib/fonts';
import { selectionTick } from '../lib/haptics';
import { useControllable } from '../lib/useControllable';
import { wrapText } from '../lib/wrapText';

/*
 * The web Tabs on a horizontal ScrollView: a strip that scrolls when the tabs
 * outgrow the screen, the active tab in a green tint, and a selection tick on
 * each change. The panels swap in place.
 */

/** `min-h-6`, padded to Apple's 44pt tap target by hitSlop. */
const TAB_HEIGHT = 24;
const MIN_TAP_TARGET = 44;
const DISABLED_OPACITY = 0.4;
const BADGE_SIZE = 15;

interface TabsState {
  value: string | undefined;
  setValue: (value: string) => void;
}

const TabsContext = createContext<TabsState>({ value: undefined, setValue: () => undefined });
/** Whether the enclosing trigger is active, so a TabBadge inverts without being told. */
const TabActiveContext = createContext(false);

export interface TabsProps extends Omit<ViewProps, 'children' | 'style'> {
  /** Controlled mode; pair with onValueChange. Omit it and the tabs keep their own state. */
  value?: string;
  defaultValue?: string;
  onValueChange?: (value: string) => void;
  children?: ReactNode;
  style?: StyleProp<ViewStyle>;
}

export function Tabs({ value, defaultValue, onValueChange, children, style, ...props }: TabsProps) {
  const [current, setValue] = useControllable<string | undefined>(
    value,
    defaultValue,
    onValueChange as ((next: string | undefined) => void) | undefined,
  );
  const context = useMemo(() => ({ value: current, setValue }), [current, setValue]);
  return (
    <TabsContext.Provider value={context}>
      <View style={[styles.tabs, style]} {...props}>
        {children}
      </View>
    </TabsContext.Provider>
  );
}

export interface TabsListProps {
  children?: ReactNode;
  style?: StyleProp<ViewStyle>;
}

/** The tab strip; it scrolls sideways when the tabs outgrow it. */
export function TabsList({ children, style }: TabsListProps) {
  return (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      accessibilityRole="tablist"
      style={styles.listScroll}
      contentContainerStyle={[styles.list, style]}
    >
      {children}
    </ScrollView>
  );
}

export interface TabsTriggerProps {
  value: string;
  disabled?: boolean;
  /** The label; a bare string is drawn in the tab's type, and a TabBadge may follow it. */
  children?: ReactNode;
  accessibilityLabel?: string;
  style?: StyleProp<ViewStyle>;
}

export function TabsTrigger({ value, disabled = false, children, accessibilityLabel, style }: TabsTriggerProps) {
  const tabs = useContext(TabsContext);
  const active = tabs.value === value;
  styles.useVariants({ active });
  return (
    <Pressable
      accessibilityRole="tab"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={{ selected: active, disabled }}
      disabled={disabled}
      hitSlop={(MIN_TAP_TARGET - TAB_HEIGHT) / 2}
      onPress={() => {
        if (active) return;
        selectionTick();
        tabs.setValue(value);
      }}
      style={({ pressed }) => [styles.tab, pressed && !active && styles.pressed, disabled && styles.disabled, style]}
    >
      {({ pressed }) => (
        <TabActiveContext.Provider value={active}>
          {wrapText(children, [styles.label, pressed && !active && styles.labelPressed])}
        </TabActiveContext.Provider>
      )}
    </Pressable>
  );
}

export interface TabsContentProps extends Omit<ViewProps, 'children' | 'style'> {
  value: string;
  children?: ReactNode;
  style?: StyleProp<ViewStyle>;
}

/** The panel for one tab; only the active one renders. */
export function TabsContent({ value, children, style, ...props }: TabsContentProps) {
  const tabs = useContext(TabsContext);
  if (tabs.value !== value) return null;
  return (
    <View style={[styles.content, style]} {...props}>
      {wrapText(children, styles.contentText)}
    </View>
  );
}

export interface TabBadgeProps {
  /** Defaults to the enclosing tab's state: it inverts on the active tab so it stays readable on the tint. */
  active?: boolean;
  /** Draws in rose (`magenta` fill, `bg` ink) when items are waiting on the person. */
  ask?: boolean;
  children?: ReactNode;
  style?: StyleProp<ViewStyle>;
}

/** The count beside a tab's label. */
export function TabBadge({ active, ask = false, children, style }: TabBadgeProps) {
  const inherited = useContext(TabActiveContext);
  styles.useVariants({ badge: ask ? 'ask' : (active ?? inherited) ? 'active' : 'idle' });
  return (
    <View style={[styles.badge, style]}>
      <Text style={styles.badgeText}>{children}</Text>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  tabs: { gap: theme.spacing(2) },
  listScroll: { flexGrow: 0 },
  list: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(1) },
  tab: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: theme.spacing(1.5),
    minHeight: TAB_HEIGHT,
    minWidth: TAB_HEIGHT,
    borderRadius: theme.borderRadius.DEFAULT,
    paddingHorizontal: theme.spacing(2),
    paddingVertical: theme.spacing(1),
    variants: {
      active: {
        true: { backgroundColor: theme.colors['tint-green'] },
        false: {},
      },
    },
  },
  pressed: { backgroundColor: theme.colors.panel },
  disabled: { opacity: DISABLED_OPACITY },
  label: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
    variants: {
      active: {
        true: { color: theme.colors.green, fontWeight: theme.fontWeight.semibold },
        false: { color: theme.colors.dim, fontWeight: theme.fontWeight.medium },
      },
    },
  },
  labelPressed: { color: theme.colors.hi },
  content: { flexGrow: 1, minHeight: 0 },
  contentText: {
    color: theme.colors.dim,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
  },
  badge: {
    alignItems: 'center',
    justifyContent: 'center',
    minHeight: BADGE_SIZE,
    minWidth: BADGE_SIZE,
    borderRadius: theme.borderRadius.full,
    paddingHorizontal: theme.spacing(1),
    variants: {
      badge: {
        active: { backgroundColor: theme.colors.green },
        ask: { backgroundColor: theme.colors.magenta },
        idle: { backgroundColor: theme.colors.panel },
      },
    },
  },
  badgeText: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize['2xs'],
    lineHeight: theme.lineHeight['2xs'],
    fontWeight: theme.fontWeight.semibold,
    variants: {
      badge: {
        active: { color: theme.colors.rail },
        ask: { color: theme.colors.bg },
        idle: { color: theme.colors.dim },
      },
    },
  },
}));
