import { type DotTone as Tone, withAlpha } from '@agimon-ai/po-theme';
import { useEffect, useRef, useState } from 'react';
import { AccessibilityInfo, Animated, type StyleProp, type ViewStyle } from 'react-native';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';

import { nativeComponentsLogger } from '../lib/logger';
import { useSurfaceActivity } from '../lib/surfaceActivity';

export type DotTone = Tone;
export type DotSize = 'xs' | 'sm' | 'md' | 'lg';

/** `bg-po-faint/40`: a thing that exists but is not live. */
const MUTED_ALPHA_PERCENT = 40;
/** Tailwind's `animate-pulse`: a 2s cycle down to half opacity and back. */
const PULSE_HALF_CYCLE_MS = 1000;
const PULSE_LOW_OPACITY = 0.5;

export interface DotProps {
  tone?: DotTone;
  size?: DotSize;
  /** Something is live: the dot breathes. */
  pulse?: boolean;
  isSurfaceActive?: boolean;
  style?: StyleProp<ViewStyle>;
}

/** The status dot: a colour and, while something is live, a pulse. Hidden from screen readers. */
export function Dot({ tone = 'neutral', size = 'sm', pulse = false, style, isSurfaceActive }: DotProps) {
  const surfaceActive = useSurfaceActivity(isSurfaceActive);
  const { theme } = useUnistyles();
  styles.useVariants({ tone, size });
  const opacity = useRef(new Animated.Value(1)).current;
  const [reduceMotion, setReduceMotion] = useState(false);
  useEffect(() => {
    if (!surfaceActive) return;
    let active = true;
    void AccessibilityInfo?.isReduceMotionEnabled?.()
      .then((enabled) => {
        if (active) setReduceMotion(enabled === true);
      })
      .catch((error: unknown) => {
        nativeComponentsLogger.warn('Dot: failed to query reduced motion preference.', { error });
        if (active) setReduceMotion(false);
      });
    const subscription = AccessibilityInfo?.addEventListener?.('reduceMotionChanged', (enabled) => {
      setReduceMotion(enabled === true);
    });
    return () => {
      active = false;
      subscription?.remove();
    };
  }, [surfaceActive]);
  useEffect(() => {
    if (!surfaceActive || !pulse || reduceMotion) {
      opacity.setValue(1);
      return undefined;
    }
    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(opacity, { toValue: PULSE_LOW_OPACITY, duration: PULSE_HALF_CYCLE_MS, useNativeDriver: true }),
        Animated.timing(opacity, { toValue: 1, duration: PULSE_HALF_CYCLE_MS, useNativeDriver: true }),
      ]),
    );
    loop.start();
    return () => loop.stop();
  }, [surfaceActive, pulse, reduceMotion, opacity]);
  return (
    <Animated.View
      accessible={false}
      importantForAccessibility="no-hide-descendants"
      accessibilityElementsHidden
      style={[
        styles.dot,
        // Alpha mixes are computed in render from useUnistyles(), not in StyleSheet.create: on web Unistyles hands
        // the stylesheet CSS variables, which withAlpha cannot read.
        tone === 'muted' && { backgroundColor: withAlpha(theme.colors.faint, MUTED_ALPHA_PERCENT) },
        { opacity },
        style,
      ]}
    />
  );
}

const styles = StyleSheet.create((theme) => ({
  dot: {
    flexShrink: 0,
    borderRadius: theme.borderRadius.full,
    variants: {
      tone: {
        neutral: { backgroundColor: theme.colors.faint },
        muted: {},
        blue: { backgroundColor: theme.colors.blue },
        green: { backgroundColor: theme.colors.green },
        yellow: { backgroundColor: theme.colors.yellow },
        red: { backgroundColor: theme.colors.red },
        magenta: { backgroundColor: theme.colors.magenta },
        violet: { backgroundColor: theme.colors.violet },
        cyan: { backgroundColor: theme.colors.cyan },
        orange: { backgroundColor: theme.colors.orange },
        teal: { backgroundColor: theme.colors.teal },
      },
      size: {
        xs: { width: theme.spacing(1), height: theme.spacing(1) },
        sm: { width: theme.spacing(1.5), height: theme.spacing(1.5) },
        md: { width: theme.spacing(2), height: theme.spacing(2) },
        lg: { width: theme.spacing(2.5), height: theme.spacing(2.5) },
      },
    },
  },
}));
