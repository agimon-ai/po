import { type StyleProp, View, type ViewStyle } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

export type LoadingStateSize = 'page' | 'panel' | 'compact' | 'inline';

export interface LoadingStateProps {
  /** What the wait is for, said once by screen readers: "Loading tasks". */
  label: string;
  /** Placeholder rows shaped like the content that will arrive. Defaults to 3 (1 when inline). */
  rows?: number;
  /** Matches the EmptyState this stands in for, so the surface keeps its place when data lands. */
  size?: LoadingStateSize;
  style?: StyleProp<ViewStyle>;
  testID?: string;
}

/** What a surface shows until its data arrives: quiet rows where the content will be, never the empty state. */
export function LoadingState({ label, rows, size = 'panel', style, testID }: LoadingStateProps) {
  styles.useVariants({ size });
  const count = Math.max(1, rows ?? (size === 'inline' ? 1 : 3));
  const lead = size === 'page' || size === 'panel';
  // ponytail: static blocks, no pulse. Add an Animated opacity loop gated on reduce-motion if a pulse is wanted.
  return (
    <View
      testID={testID}
      accessible
      accessibilityRole="progressbar"
      accessibilityLabel={label}
      accessibilityLiveRegion="polite"
      accessibilityState={{ busy: true }}
      style={[styles.frame, style]}
    >
      {Array.from({ length: count }, (_, index) => (
        <View key={index} style={styles.row}>
          {lead ? <View style={[styles.block, styles.lead]} /> : null}
          <View style={styles.lines}>
            <View style={[styles.block, styles.title, { width: index % 2 === 0 ? '60%' : '40%' }]} />
            {size === 'inline' ? null : <View style={[styles.block, styles.meta]} />}
          </View>
        </View>
      ))}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  frame: {
    alignSelf: 'stretch',
    minWidth: 0,
    variants: {
      size: {
        page: { gap: theme.spacing(4), paddingHorizontal: theme.spacing(3), paddingVertical: theme.spacing(6) },
        panel: { gap: theme.spacing(3), paddingHorizontal: theme.spacing(3), paddingVertical: theme.spacing(4) },
        compact: { gap: theme.spacing(2.5), padding: theme.spacing(3) },
        inline: { gap: theme.spacing(2) },
      },
    },
  },
  row: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(3), minWidth: 0 },
  lines: { flex: 1, gap: theme.spacing(1.5), minWidth: 0 },
  block: { backgroundColor: theme.colors['border-soft'], borderRadius: theme.borderRadius.sm },
  lead: { width: 32, height: 32, borderRadius: 16 },
  title: { height: 14 },
  meta: { height: 12, width: '80%' },
}));
