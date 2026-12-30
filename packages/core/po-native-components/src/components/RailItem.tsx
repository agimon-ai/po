import type { ComponentType } from 'react';
import { Pressable, Text } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { ChevronRightIcon, type IconProps } from '../icons/icons';
import { fontOf } from '../lib/fonts';

const MIN_ROW_HEIGHT = 48;

export interface RailItemProps {
  icon: ComponentType<IconProps>;
  label: string;
  active?: boolean;
  onPress: () => void;
  testID?: string;
}

/** One row of the phone drawer's Po menu, the native form of the web rail's plugin rows: icon, label, chevron. */
export function RailItem({ icon: Icon, label, active, onPress, testID }: RailItemProps) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={active !== undefined ? { selected: active } : undefined}
      onPress={onPress}
      testID={testID}
      style={({ pressed }) => [styles.row, active && styles.active, pressed && styles.pressed]}
    >
      <Icon size={20} color="green" />
      <Text style={styles.label} numberOfLines={1}>
        {label}
      </Text>
      <ChevronRightIcon size={14} color="faint" />
    </Pressable>
  );
}

const styles = StyleSheet.create((theme) => ({
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: theme.spacing(3),
    minHeight: MIN_ROW_HEIGHT,
    paddingHorizontal: theme.spacing(3),
    borderRadius: theme.borderRadius.md,
    backgroundColor: theme.colors.panel,
  },
  active: {
    borderWidth: 1,
    borderColor: theme.colors.selected,
  },
  pressed: { opacity: 0.7 },
  label: {
    flex: 1,
    minWidth: 0,
    color: theme.colors.hi,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
    fontWeight: theme.fontWeight.medium,
  },
}));
