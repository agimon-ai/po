import { Text, type TextProps } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { fontOf } from '../lib/fonts';

export interface LabelProps extends TextProps {
  /** The field it names is disabled; the label fades with it. */
  disabled?: boolean;
}

/**
 * A field's name. Give it a `nativeID` and point the field's
 * `accessibilityLabelledBy` at it so a screen reader reads the two together.
 */
export function Label({ disabled = false, style, ...props }: LabelProps) {
  return <Text style={[styles.label, disabled && styles.disabled, style]} {...props} />;
}

const DISABLED_OPACITY = 0.5;

const styles = StyleSheet.create((theme) => ({
  label: {
    color: theme.colors.text,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
    fontWeight: theme.fontWeight.medium,
  },
  disabled: { opacity: DISABLED_OPACITY },
}));
