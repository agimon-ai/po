import { IconColorContext } from '@agimon-ai/po-native-components/shell';
import { type NativeColorToken, withAlpha } from '@agimon-ai/po-theme';
import type { ReactNode } from 'react';
import { Pressable, type PressableProps, type StyleProp, type ViewStyle } from 'react-native';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';

import { fontOf } from '../lib/fonts';
import { impactLight } from '../lib/haptics';
import { wrapText } from '../lib/wrapText';
import { Spinner } from './Spinner';

export type ButtonVariant =
  | 'primary'
  | 'secondary'
  | 'outline'
  | 'ghost'
  | 'subtle'
  | 'danger'
  | 'danger-outline'
  | 'success'
  | 'link';
export type ButtonSize = 'xs' | 'sm' | 'md' | 'lg' | 'icon' | 'icon-md' | 'card';

/** Apple's and Google's minimum tap target; a smaller visual box makes up the rest with hitSlop. */
const MIN_TAP_TARGET = 44;
const DISABLED_OPACITY = 0.4;
const PRESSED_FILL_OPACITY = 0.85;
const RIPPLE_ALPHA_PERCENT = 20;
/** `hover:border-po-green/50`. */
const PRESSED_EDGE_ALPHA_PERCENT = 50;

/** The visual height of each size, from which hitSlop pads the tap target to 44pt. Text sizes grow past it with large type. */
const SIZE_HEIGHT: Readonly<Record<ButtonSize, number>> = {
  xs: 24,
  sm: 28,
  md: 32,
  lg: 36,
  icon: 24,
  'icon-md': 32,
  card: MIN_TAP_TARGET,
};

/** The label ink of each variant, and the ink it lifts to while pressed (the web hover). */
const INK: Readonly<Record<ButtonVariant, { rest: NativeColorToken; pressed: NativeColorToken }>> = {
  primary: { rest: 'on-selected', pressed: 'on-selected' },
  secondary: { rest: 'magenta', pressed: 'magenta' },
  outline: { rest: 'dim', pressed: 'hi' },
  ghost: { rest: 'dim', pressed: 'hi' },
  subtle: { rest: 'dim', pressed: 'hi' },
  danger: { rest: 'rail', pressed: 'rail' },
  'danger-outline': { rest: 'red', pressed: 'red' },
  success: { rest: 'rail', pressed: 'rail' },
  link: { rest: 'blue', pressed: 'blue' },
};

/** Presses that commit something get a light impact; the rest stay quiet. */
const HAPTIC_VARIANTS: ReadonlySet<ButtonVariant> = new Set(['primary', 'danger', 'success']);

export interface ButtonProps extends Omit<PressableProps, 'children' | 'style'> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  /** Work is in flight: the button shows a spinner and stops accepting presses. */
  loading?: boolean;
  /** What the spinner announces while loading; omit it and the wait is silent. */
  loadingLabel?: string;
  /** A bare string is drawn as the label; elements (an icon, a card's lines) render as given. */
  children?: ReactNode;
  style?: StyleProp<ViewStyle>;
}

/** The one button: every variant is a theme token, a press dims or lifts it, and committing presses buzz once. */
export function Button({
  variant = 'outline',
  size = 'md',
  loading = false,
  loadingLabel,
  disabled,
  onPress,
  children,
  style,
  hitSlop,
  accessibilityState,
  ...props
}: ButtonProps) {
  const { theme } = useUnistyles();
  styles.useVariants({ variant, size });
  const inactive = (disabled ?? false) || loading;
  const slop = Math.max(0, (MIN_TAP_TARGET - SIZE_HEIGHT[size]) / 2);
  const ink = INK[variant];
  return (
    <Pressable
      accessibilityRole={variant === 'link' ? 'link' : 'button'}
      accessibilityState={{ ...accessibilityState, disabled: inactive, busy: loading }}
      accessibilityValue={loading && loadingLabel !== undefined ? { text: loadingLabel } : undefined}
      disabled={inactive}
      hitSlop={hitSlop ?? slop}
      android_ripple={{ color: withAlpha(theme.colors[ink.pressed], RIPPLE_ALPHA_PERCENT), borderless: false }}
      onPress={(event) => {
        if (HAPTIC_VARIANTS.has(variant)) impactLight();
        onPress?.(event);
      }}
      style={({ pressed }) => [
        styles.button,
        pressed && styles.pressed,
        // Alpha mixes are computed in render from useUnistyles(), not in StyleSheet.create: on web Unistyles hands
        // the stylesheet CSS variables, which withAlpha cannot read.
        pressed && variant === 'outline' && { borderColor: withAlpha(theme.colors.green, PRESSED_EDGE_ALPHA_PERCENT) },
        inactive && styles.disabled,
        style,
      ]}
      {...props}
    >
      {({ pressed }) => {
        const token = pressed ? ink.pressed : ink.rest;
        return (
          <IconColorContext.Provider value={token}>
            {loading ? <Spinner color={token} /> : null}
            {wrapText(children, [styles.label, pressed && styles.labelPressed, { color: theme.colors[token] }])}
          </IconColorContext.Provider>
        );
      }}
    </Pressable>
  );
}

const styles = StyleSheet.create((theme) => ({
  button: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: theme.spacing(1.5),
    borderRadius: theme.borderRadius.md,
    borderWidth: 1,
    borderColor: 'transparent',
    overflow: 'hidden',
    variants: {
      variant: {
        primary: { backgroundColor: theme.colors.selected },
        secondary: { borderColor: theme.colors['edge-magenta'], backgroundColor: theme.colors['tint-magenta'] },
        outline: { borderColor: theme.colors.border },
        ghost: {},
        subtle: { backgroundColor: theme.colors.panel },
        danger: { backgroundColor: theme.colors.red },
        'danger-outline': { borderColor: theme.colors['edge-red'], backgroundColor: theme.colors['tint-red'] },
        success: { backgroundColor: theme.colors.green },
        link: {},
      },
      size: {
        // minHeight, not height: a label at a large Dynamic Type size wraps and grows instead of clipping.
        xs: {
          minHeight: SIZE_HEIGHT.xs,
          paddingHorizontal: theme.spacing(1.5),
          paddingVertical: theme.spacing(0.5),
          borderRadius: theme.borderRadius.DEFAULT,
        },
        sm: { minHeight: SIZE_HEIGHT.sm, paddingHorizontal: theme.spacing(2.5), paddingVertical: theme.spacing(0.5) },
        md: { minHeight: SIZE_HEIGHT.md, paddingHorizontal: theme.spacing(3), paddingVertical: theme.spacing(0.5) },
        lg: { minHeight: SIZE_HEIGHT.lg, paddingHorizontal: theme.spacing(3.5), paddingVertical: theme.spacing(0.5) },
        icon: {
          width: SIZE_HEIGHT.icon,
          height: SIZE_HEIGHT.icon,
          padding: 0,
          borderRadius: theme.borderRadius.DEFAULT,
        },
        'icon-md': { width: SIZE_HEIGHT['icon-md'], height: SIZE_HEIGHT['icon-md'], padding: 0 },
        card: {
          alignSelf: 'stretch',
          flexDirection: 'column',
          alignItems: 'stretch',
          justifyContent: 'flex-start',
          gap: theme.spacing(1),
          minHeight: SIZE_HEIGHT.card,
          paddingHorizontal: 11,
          paddingVertical: theme.spacing(2.5),
        },
      },
    },
  },
  pressed: {
    variants: {
      variant: {
        primary: { opacity: PRESSED_FILL_OPACITY },
        secondary: { opacity: PRESSED_FILL_OPACITY },
        outline: {},
        ghost: { backgroundColor: theme.colors.panel },
        subtle: { backgroundColor: theme.colors.deep },
        danger: { opacity: PRESSED_FILL_OPACITY },
        'danger-outline': { opacity: PRESSED_FILL_OPACITY },
        success: { opacity: PRESSED_FILL_OPACITY },
        link: {},
      },
    },
  },
  disabled: { opacity: DISABLED_OPACITY },
  label: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontWeight: theme.fontWeight.medium,
    variants: {
      variant: {
        primary: { fontWeight: theme.fontWeight.semibold },
        secondary: { fontWeight: theme.fontWeight.semibold },
        outline: {},
        ghost: {},
        subtle: {},
        danger: { fontWeight: theme.fontWeight.semibold },
        'danger-outline': { fontWeight: theme.fontWeight.semibold },
        success: { fontWeight: theme.fontWeight.semibold },
        link: {},
      },
      size: {
        xs: { fontSize: theme.fontSize.sm, lineHeight: theme.lineHeight.sm },
        sm: { fontSize: theme.fontSize.sm, lineHeight: theme.lineHeight.sm },
        md: { fontSize: theme.fontSize.base, lineHeight: theme.lineHeight.base },
        lg: { fontSize: theme.fontSize.base, lineHeight: theme.lineHeight.base },
        icon: { fontSize: theme.fontSize.base, lineHeight: theme.lineHeight.base },
        'icon-md': { fontSize: theme.fontSize.base, lineHeight: theme.lineHeight.base },
        card: { fontSize: theme.fontSize.base, lineHeight: theme.lineHeight.base },
      },
    },
  },
  labelPressed: {
    variants: {
      variant: {
        primary: {},
        secondary: {},
        outline: {},
        ghost: {},
        subtle: {},
        danger: {},
        'danger-outline': {},
        success: {},
        link: { textDecorationLine: 'underline' },
      },
    },
  },
}));
