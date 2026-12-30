import { View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

export interface ProgressProps {
  label: string;
  value: number;
  max: number;
}

/** Determinate, read-only progress. Omit the bar when the total is unknown. */
export function Progress({ label, value, max }: ProgressProps) {
  if (!Number.isFinite(max) || max <= 0 || !Number.isFinite(value)) return null;
  const now = Math.max(0, Math.min(value, max));
  return (
    <View
      accessible
      accessibilityRole="progressbar"
      accessibilityLabel={label}
      accessibilityValue={{ min: 0, now, max }}
      style={styles.track}
    >
      <View style={[styles.fill, { width: `${(now / max) * 100}%` }]} />
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  track: {
    alignSelf: 'stretch',
    height: theme.spacing(1.5),
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.border,
    overflow: 'hidden',
  },
  fill: { height: '100%', backgroundColor: theme.colors.green },
}));
