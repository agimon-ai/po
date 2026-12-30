import { useT } from '@agimon-ai/po-core/native';
import { CountBadge, fontOf, type IconProps, selectionTick } from '@agimon-ai/po-native-components';
import { withAlpha } from '@agimon-ai/po-theme';
import type { ComponentType } from 'react';
import { Pressable, Text, View } from 'react-native';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';

export interface TabBarItem {
  key: string;
  label: string;
  Icon: ComponentType<IconProps>;
  /** Things waiting for the person. A gentle ask, so it wears rose, never red. */
  badge?: number;
}

export interface TabBarProps {
  items: readonly TabBarItem[];
  activeKey: string;
  onSelect: (key: string) => void;
}

const BAR_HEIGHT = 64;
/** The capsule lets a little of the scrolled content show through, like the system bar. */
const BAR_FILL_ALPHA_PERCENT = 94;
/** A soft lift: faint ink in light, a deeper pool of the background in dark. */
const SHADOW_ALPHA_PERCENT = { light: 8, dark: 60 } as const;

/** Space a scrolling screen leaves at its bottom so its last row clears the floating bar. */
export const TAB_BAR_CLEARANCE = BAR_HEIGHT + 32;

/**
 * Po's floating tab bar: a capsule over the content, with the current tab on a jade tint.
 * Drawn for @react-navigation/bottom-tabs' `tabBar` slot, but takes plain props so a story can render it.
 */
export function TabBar({ items, activeKey, onSelect }: TabBarProps) {
  const t = useT();
  const { theme } = useUnistyles();
  // Computed in render, not in StyleSheet.create: on web Unistyles hands the stylesheet CSS variables,
  // which withAlpha cannot read.
  const dark = theme.scheme === 'dark';
  const fill = {
    backgroundColor: withAlpha(theme.colors.panel, BAR_FILL_ALPHA_PERCENT),
    shadowColor: withAlpha(dark ? theme.colors.bg : theme.colors.hi, SHADOW_ALPHA_PERCENT[dark ? 'dark' : 'light']),
  };
  return (
    <View style={styles.dock} pointerEvents="box-none">
      <View style={[styles.bar, fill]} accessibilityRole="tablist">
        {items.map(({ key, label, Icon, badge }) => {
          const active = key === activeKey;
          const waiting = badge !== undefined && badge > 0;
          return (
            <Pressable
              key={key}
              accessibilityRole="tab"
              accessibilityState={{ selected: active }}
              accessibilityLabel={
                waiting
                  ? t('native.tabBar.waiting', '{label}, {count} waiting', { label, count: String(badge) })
                  : label
              }
              onPress={() => {
                if (active) return;
                selectionTick();
                onSelect(key);
              }}
              style={({ pressed }) => [styles.item, active && styles.itemActive, pressed && styles.itemPressed]}
            >
              <View>
                <Icon size={22} color={active ? 'green' : 'dim'} />
                {waiting ? <CountBadge count={badge} style={styles.badge} /> : null}
              </View>
              <Text style={styles.label(active)} numberOfLines={1}>
                {label}
              </Text>
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}

const styles = StyleSheet.create((theme, rt) => ({
  dock: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    paddingHorizontal: theme.spacing(5),
    // Sits just above the home indicator, the way iOS floats its own bar.
    paddingBottom: Math.max(rt.insets.bottom - theme.spacing(2), theme.spacing(3)),
  },
  bar: {
    flexDirection: 'row',
    height: BAR_HEIGHT,
    padding: theme.spacing(1.5),
    gap: theme.spacing(1),
    borderRadius: BAR_HEIGHT / 2,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: theme.colors['border-soft'],
    shadowOpacity: 1,
    shadowRadius: 16,
    shadowOffset: { width: 0, height: 6 },
    elevation: 8,
  },
  item: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    gap: theme.spacing(0.5),
    borderRadius: (BAR_HEIGHT - theme.spacing(3)) / 2,
  },
  itemActive: { backgroundColor: theme.colors['tint-green'] },
  itemPressed: { transform: [{ scale: 0.96 }] },
  label: (active: boolean) => ({
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.xs,
    lineHeight: theme.lineHeight.xs,
    fontWeight: active ? theme.fontWeight.semibold : theme.fontWeight.medium,
    color: active ? theme.colors.green : theme.colors.dim,
  }),
  badge: { position: 'absolute', top: -4, right: -10 },
}));
