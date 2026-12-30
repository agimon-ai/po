import { clockRefreshMs, clockText } from '@agimon-ai/po-web-components/text';
import { useEffect, useState } from 'react';
import { AppState, type StyleProp, TextInput, type TextInputProps, type TextStyle } from 'react-native';
import Animated, { useAnimatedProps, useSharedValue } from 'react-native-reanimated';
import { StyleSheet } from 'react-native-unistyles';

import { useSurfaceActivity } from '../exports/surfaceActivity';

const AnimatedTextInput = Animated.createAnimatedComponent(TextInput);

/** What a custom clock shows at `now`, and how long until it changes; no `nextMs` freezes it. */
export interface LiveDurationReading {
  text: string;
  nextMs?: number;
}

export type LiveDurationProps = {
  isSurfaceActive?: boolean;
  style?: StyleProp<TextStyle>;
} & (
  | {
      /** The copy before the elapsed time, such as "running". */
      label: string;
      /** Epoch milliseconds the clock counts from. */
      since: number;
      clock?: undefined;
    }
  | {
      /** A custom format; keep it stable (useCallback), since a new function restarts the clock. */
      clock: (now: number) => LiveDurationReading;
      label?: undefined;
      since?: undefined;
    }
);

/**
 * "running · 12m" that ages by itself, or any `clock` format. Each change writes a shared value the UI thread
 * draws, so a list of running work re-renders nothing to keep its clocks current. It sleeps while the app is in
 * the background and catches up on return. Read-only and not focusable: it sits inside a row whose own label
 * speaks for it.
 */
export function LiveDuration({ label, since, clock, style, isSurfaceActive }: LiveDurationProps) {
  const surfaceActive = useSurfaceActivity(isSurfaceActive);
  const read = (now: number): LiveDurationReading =>
    clock ? clock(now) : { text: clockText({ label, since }, now), nextMs: clockRefreshMs(since, now) };
  // The first paint's text; the effect below keeps it current from then on.
  const [initial] = useState(() => read(Date.now()).text);
  const text = useSharedValue(initial);
  useEffect(() => {
    if (!surfaceActive) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = (): void => {
      clearTimeout(timer);
      timer = undefined;
      if (AppState.currentState !== 'active') return;
      const reading = read(Date.now());
      text.value = reading.text;
      if (reading.nextMs !== undefined) timer = setTimeout(tick, Math.max(1, reading.nextMs));
    };
    const subscription = AppState.addEventListener('change', tick);
    tick();
    return () => {
      clearTimeout(timer);
      subscription.remove();
    };
    // read is rebuilt each render from exactly these inputs.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [surfaceActive, label, since, clock, text]);
  const animatedProps = useAnimatedProps(() => ({ text: text.value }) as TextInputProps);
  return (
    <AnimatedTextInput
      editable={false}
      focusable={false}
      pointerEvents="none"
      underlineColorAndroid="transparent"
      defaultValue={initial}
      animatedProps={animatedProps}
      style={[styles.text, style]}
    />
  );
}

const styles = StyleSheet.create({
  // A TextInput pads itself on Android; a status line sits flush like the Text beside it.
  text: { padding: 0, margin: 0 },
});
