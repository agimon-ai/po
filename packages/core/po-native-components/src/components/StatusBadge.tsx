import type { NativeColorToken, StatusTone as Tone } from '@agimon-ai/po-theme';
import type { ReactNode } from 'react';
import { type StyleProp, View, type ViewProps, type ViewStyle } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { fontOf } from '../lib/fonts';
import { STATUS_COLORS } from '../lib/tone';
import { wrapText } from '../lib/wrapText';

export type StatusTone = Tone;
export type StatusBadgeSize = 'xs' | 'sm' | 'md' | 'lg';

/**
 * The border token a card wears for a status, the same tint family as the
 * badge. MessageItem builds its frame from this table, so a card and its badge
 * can never disagree about a tone's edge.
 */
export const STATUS_EDGE: Readonly<Record<StatusTone, NativeColorToken>> = {
  neutral: 'border',
  running: 'edge-yellow',
  ok: 'edge-green',
  error: 'edge-red',
  info: 'edge-blue',
  accent: 'edge-magenta',
};

export interface StatusBadgeProps extends Omit<ViewProps, 'children' | 'style'> {
  tone?: StatusTone;
  size?: StatusBadgeSize;
  children?: ReactNode;
  style?: StyleProp<ViewStyle>;
}

/** The tinted outcome pill: running, ok, error and their kin. */
export function StatusBadge({ tone = 'neutral', size = 'sm', children, style, ...props }: StatusBadgeProps) {
  styles.useVariants({ tone, size });
  return (
    <View style={[styles.badge, style]} {...props}>
      {wrapText(children, styles.label)}
    </View>
  );
}

const styles = StyleSheet.create((theme) => {
  const fill = (tone: StatusTone) => ({ backgroundColor: theme.colors[STATUS_COLORS[tone].fill] });
  const ink = (tone: StatusTone) => ({ color: theme.colors[STATUS_COLORS[tone].ink] });
  return {
    badge: {
      flexDirection: 'row',
      alignItems: 'center',
      alignSelf: 'flex-start',
      flexShrink: 0,
      gap: theme.spacing(1.5),
      borderRadius: theme.borderRadius.sm,
      variants: {
        tone: {
          neutral: fill('neutral'),
          running: fill('running'),
          ok: fill('ok'),
          error: fill('error'),
          info: fill('info'),
          accent: fill('accent'),
        },
        size: {
          xs: { paddingHorizontal: theme.spacing(1.5), paddingVertical: 1 },
          sm: { paddingHorizontal: 7, paddingVertical: 3 },
          md: { height: 21, paddingHorizontal: theme.spacing(2) },
          lg: { height: theme.spacing(6), paddingHorizontal: theme.spacing(2.5) },
        },
      },
    },
    label: {
      fontFamily: fontOf(theme.fontFamily.sans),
      fontWeight: theme.fontWeight.semibold,
      variants: {
        tone: {
          neutral: ink('neutral'),
          running: ink('running'),
          ok: ink('ok'),
          error: ink('error'),
          info: ink('info'),
          accent: ink('accent'),
        },
        size: {
          xs: { fontSize: theme.fontSize.sm, lineHeight: theme.lineHeight.sm },
          sm: { fontSize: theme.fontSize.sm, lineHeight: theme.lineHeight.sm },
          md: { fontSize: theme.fontSize.sm, lineHeight: theme.lineHeight.sm },
          lg: { fontSize: theme.fontSize.base, lineHeight: theme.lineHeight.base },
        },
      },
    },
  };
});
