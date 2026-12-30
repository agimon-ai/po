import { useRef, useState } from 'react';
import { type GestureResponderEvent, type StyleProp, View, type ViewStyle } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

const MIN_TAP_TARGET = 44;
/** VoiceOver and TalkBack adjust by one twentieth of the range per swipe. */
const ACCESSIBILITY_STEPS = 20;

export interface SeekBarProps {
  value: number;
  max: number;
  /** Called once, on release, with the chosen value. Dragging only moves the thumb. */
  onSeek: (value: number) => void;
  accessibilityLabel: string;
  /** What screen readers announce for the current value, such as a clock time. */
  valueText?: string;
  disabled?: boolean;
  style?: StyleProp<ViewStyle>;
}

const clamp = (fraction: number) => (Number.isFinite(fraction) ? Math.min(1, Math.max(0, fraction)) : 0);

/** A horizontal scrubber: tap or drag anywhere on the 44pt track to choose a position. */
export function SeekBar({ value, max, onSeek, accessibilityLabel, valueText, disabled, style }: SeekBarProps) {
  const width = useRef(0);
  const origin = useRef(0);
  const [dragging, setDragging] = useState<number>();
  const enabled = !disabled && Number.isFinite(max) && max > 0;
  const fraction = dragging ?? (max > 0 ? clamp(value / max) : 0);
  // Children ignore touches, so pageX minus the grant's offset stays relative to this view as the finger moves.
  const at = (event: GestureResponderEvent) =>
    width.current > 0 ? clamp((event.nativeEvent.pageX - origin.current) / width.current) : 0;
  return (
    <View
      accessible
      accessibilityRole="adjustable"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={{ disabled: !enabled }}
      accessibilityValue={enabled ? { min: 0, max, now: value, ...(valueText ? { text: valueText } : {}) } : undefined}
      accessibilityActions={enabled ? [{ name: 'increment' }, { name: 'decrement' }] : undefined}
      onAccessibilityAction={({ nativeEvent }) => {
        const step = (nativeEvent.actionName === 'increment' ? 1 : -1) * (max / ACCESSIBILITY_STEPS);
        if (enabled) onSeek(Math.min(max, Math.max(0, value + step)));
      }}
      style={[styles.root, !enabled && styles.disabled, style]}
      onLayout={(event) => {
        width.current = event.nativeEvent.layout.width;
      }}
      onStartShouldSetResponder={() => enabled}
      onMoveShouldSetResponder={() => enabled}
      // Keep the drag when a parent scroll view or annotation surface asks for it.
      onResponderTerminationRequest={() => false}
      onResponderGrant={(event) => {
        origin.current = event.nativeEvent.pageX - event.nativeEvent.locationX;
        setDragging(at(event));
      }}
      onResponderMove={(event) => setDragging(at(event))}
      onResponderRelease={(event) => {
        setDragging(undefined);
        onSeek(at(event) * max);
      }}
      onResponderTerminate={() => setDragging(undefined)}
    >
      <View pointerEvents="none" style={styles.track}>
        <View style={[styles.fill, { width: `${fraction * 100}%` }]} />
      </View>
      <View pointerEvents="none" style={[styles.thumb, { left: `${fraction * 100}%` }]} />
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  root: { height: MIN_TAP_TARGET, justifyContent: 'center' },
  disabled: { opacity: 0.4 },
  track: { height: 4, borderRadius: theme.borderRadius.full, backgroundColor: theme.colors.border, overflow: 'hidden' },
  fill: { height: '100%', backgroundColor: theme.colors.green },
  thumb: {
    position: 'absolute',
    width: 16,
    height: 16,
    marginLeft: -8,
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.hi,
  },
}));
