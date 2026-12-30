import { type ChipTone, withAlpha } from '@agimon-ai/po-theme';
import type { ReactNode } from 'react';
import { type StyleProp, View, type ViewProps, type ViewStyle } from 'react-native';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';

import { fontOf } from '../lib/fonts';
import { CHIP_INK } from '../lib/tone';
import { wrapText } from '../lib/wrapText';

export type BadgeTone = ChipTone;
export type BadgeSize = 'xs' | 'sm' | 'md' | 'lg';

/** `border-po-<accent>/40`. */
const EDGE_ALPHA_PERCENT = 40;

export interface BadgeProps extends Omit<ViewProps, 'children' | 'style'> {
  tone?: BadgeTone;
  /** The same rungs Button names, so a chip can sit beside a button of any size. */
  size?: BadgeSize;
  children?: ReactNode;
  style?: StyleProp<ViewStyle>;
}

/** An outlined chip in one of the accent tones. */
export function Badge({ tone = 'neutral', size = 'sm', children, style, ...props }: BadgeProps) {
  const { theme } = useUnistyles();
  styles.useVariants({ tone, size });
  // Alpha mixes are computed in render from useUnistyles(), not in StyleSheet.create: on web Unistyles hands
  // the stylesheet CSS variables, which withAlpha cannot read.
  const edge =
    tone === 'neutral' ? undefined : { borderColor: withAlpha(theme.colors[CHIP_INK[tone]], EDGE_ALPHA_PERCENT) };
  return (
    <View style={[styles.badge, edge, style]} {...props}>
      {wrapText(children, styles.label)}
    </View>
  );
}

const styles = StyleSheet.create((theme) => {
  const ink = (tone: ChipTone) => ({ color: theme.colors[CHIP_INK[tone]] });
  return {
    badge: {
      flexDirection: 'row',
      alignItems: 'center',
      alignSelf: 'flex-start',
      gap: theme.spacing(1.5),
      borderRadius: theme.borderRadius.DEFAULT,
      borderWidth: 1,
      borderColor: theme.colors.border,
      variants: {
        size: {
          xs: { paddingHorizontal: theme.spacing(1.5), paddingVertical: 1 },
          sm: { paddingHorizontal: theme.spacing(2), paddingVertical: theme.spacing(0.5) },
          md: { paddingHorizontal: theme.spacing(2.5), paddingVertical: theme.spacing(1) },
          lg: { paddingHorizontal: theme.spacing(3), paddingVertical: theme.spacing(1.5) },
        },
      },
    },
    label: {
      fontFamily: fontOf(theme.fontFamily.sans),
      variants: {
        tone: {
          neutral: ink('neutral'),
          blue: ink('blue'),
          green: ink('green'),
          yellow: ink('yellow'),
          red: ink('red'),
          magenta: ink('magenta'),
          violet: ink('violet'),
          cyan: ink('cyan'),
          orange: ink('orange'),
          teal: ink('teal'),
        },
        size: {
          xs: { fontSize: theme.fontSize.sm, lineHeight: theme.lineHeight.sm, fontWeight: theme.fontWeight.semibold },
          sm: { fontSize: theme.fontSize.sm, lineHeight: theme.lineHeight.sm },
          md: { fontSize: theme.fontSize.sm, lineHeight: theme.lineHeight.sm },
          lg: { fontSize: theme.fontSize.base, lineHeight: theme.lineHeight.base },
        },
      },
    },
  };
});
