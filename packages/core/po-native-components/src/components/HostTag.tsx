import { t } from '@agimon-ai/po-core/native';
import { Text } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { fontOf } from '../lib/fonts';
import { agentInitials } from './AgentAvatar';
import { Badge } from './Badge';

/** A computer's display label, never an authority or connection indicator. */
export function HostTag({ label }: { label: string }) {
  return (
    <Badge accessibilityLabel={t('nativeComponents.hostTag.label', 'Computer: {label}', { label })} style={styles.tag}>
      <Text style={styles.initials}>{agentInitials(label)}</Text>
      <Text style={styles.label} numberOfLines={1}>
        {label}
      </Text>
    </Badge>
  );
}
const styles = StyleSheet.create((theme) => ({
  tag: { maxWidth: '100%', flexShrink: 1 },
  initials: { fontFamily: fontOf(theme.fontFamily.sans), fontSize: theme.fontSize.xs, color: theme.colors.dim },
  label: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    color: theme.colors.dim,
    flexShrink: 1,
  },
}));
