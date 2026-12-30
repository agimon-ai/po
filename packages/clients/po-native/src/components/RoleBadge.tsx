import { Badge, fontOf } from '@agimon-ai/po-native-components';
import { Text } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

/** An assistant's position beside its name. At most half the row, so a long position never hides the name. */
export function RoleBadge({ role }: { role: string }) {
  return (
    <Badge tone="green" size="xs" style={styles.badge}>
      <Text style={styles.role} numberOfLines={1}>
        {role}
      </Text>
    </Badge>
  );
}

const styles = StyleSheet.create((theme) => ({
  badge: { flexShrink: 0, maxWidth: '50%' },
  role: {
    flexShrink: 1,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.green,
  },
}));
