import RNSegmentedControl, {
  type SegmentedControlProps as RNSegmentedControlProps,
} from '@react-native-segmented-control/segmented-control';
import type { ComponentType } from 'react';
import type { StyleProp, ViewStyle } from 'react-native';
import { StyleSheet, withUnistyles } from 'react-native-unistyles';

import { fontOf } from '../lib/fonts';
import { selectionTick } from '../lib/haptics';

/** Theme colours reach the third-party control through withUnistyles, so it follows theme changes. */
const ThemedSegmentedControl = withUnistyles(RNSegmentedControl as ComponentType<RNSegmentedControlProps>, (theme) => ({
  backgroundColor: theme.colors.deep,
  tintColor: theme.colors['tint-green'],
  fontStyle: {
    color: theme.colors.dim,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.medium,
  },
  activeFontStyle: {
    color: theme.colors.green,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.semibold,
  },
  appearance: theme.scheme,
}));

export interface SegmentedControlOption {
  value: string;
  label: string;
}

export interface SegmentedControlProps {
  /** The segments, in order. */
  options: readonly SegmentedControlOption[];
  /** The selected option's value. */
  value: string;
  onValueChange: (value: string) => void;
  disabled?: boolean;
  /** What the control is for, such as "Status". */
  accessibilityLabel?: string;
  style?: StyleProp<ViewStyle>;
}

/**
 * A short exclusive choice, such as a task's status: the platform's own
 * segmented control on iOS, the library's drawn fallback elsewhere, with a
 * selection tick on each change. It is the native stand-in for a web Select
 * with a handful of options.
 */
export function SegmentedControl({
  options,
  value,
  onValueChange,
  disabled = false,
  accessibilityLabel,
  style,
}: SegmentedControlProps) {
  return (
    <ThemedSegmentedControl
      values={options.map((option) => option.label)}
      selectedIndex={options.findIndex((option) => option.value === value)}
      enabled={!disabled}
      accessibilityLabel={accessibilityLabel}
      accessibilityState={{ disabled }}
      onChange={(event) => {
        const next = options[event.nativeEvent.selectedSegmentIndex];
        if (next === undefined || next.value === value) return;
        selectionTick();
        onValueChange(next.value);
      }}
      style={[styles.control, style]}
    />
  );
}

const styles = StyleSheet.create((theme) => ({
  control: { minHeight: 32, borderRadius: theme.borderRadius.md },
}));
