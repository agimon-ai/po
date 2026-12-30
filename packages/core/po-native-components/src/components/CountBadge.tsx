import { type StyleProp, Text, View, type ViewStyle } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { fontOf } from '../lib/fonts';

export interface CountBadgeProps {
  /** Things waiting for the person; zero or less renders nothing. */
  count: number;
  /** Placement, usually absolute on an icon's top-right; `borderColor` matches the surface behind it. */
  style?: StyleProp<ViewStyle>;
}

/**
 * The rose count of things waiting for the person, worn on an icon or avatar corner.
 * A gentle ask, so it is rose, never red. Hidden from screen readers: the owner names the count.
 */
export function CountBadge({ count, style }: CountBadgeProps) {
  if (count <= 0) return null;
  return (
    <View accessible={false} importantForAccessibility="no-hide-descendants" style={[styles.badge, style]}>
      <Text style={styles.text}>{count > 9 ? '9+' : String(count)}</Text>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  badge: {
    minWidth: 16,
    height: 16,
    paddingHorizontal: 4,
    borderRadius: 8,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: theme.colors.magenta,
    borderWidth: 1.5,
    borderColor: theme.colors.panel,
  },
  text: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize['2xs'],
    lineHeight: 12,
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.bg,
  },
}));
