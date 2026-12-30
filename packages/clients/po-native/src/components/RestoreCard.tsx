import { useT } from '@agimon-ai/po-core/native';
import { Button, fontOf, LockIcon, Panel } from '@agimon-ai/po-native-components';
import { Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

export interface RestoreCardProps {
  /** The paired computer's name as the host reported it. */
  hostLabel: string;
  onRestore: () => void;
  /** A sign-in with this phone's device key is in flight. */
  busy?: boolean;
  /** Why the last attempt did not connect. */
  reason?: string;
}

/** Home's card for a computer this phone already trusts but cannot reach: one tap signs in again, no code. */
export function RestoreCard({ hostLabel, onRestore, busy = false, reason }: RestoreCardProps) {
  const t = useT();
  return (
    <Panel style={styles.card}>
      <View style={styles.head}>
        <View style={styles.badge}>
          <LockIcon size={16} color="green" />
        </View>
        <View style={styles.headText}>
          <Text style={styles.title} numberOfLines={1}>
            {hostLabel || t('native.restore.yourComputer', 'Your computer')}
          </Text>
          <Text style={styles.meta}>{t('native.restore.paired', 'Paired with this phone')}</Text>
        </View>
      </View>
      {reason ? (
        <Text style={styles.reason} accessibilityLiveRegion="polite">
          {reason}
        </Text>
      ) : null}
      <Button
        variant="primary"
        size="lg"
        loading={busy}
        loadingLabel={t('native.restore.restoring', 'Restoring the connection')}
        onPress={onRestore}
        accessibilityLabel={t('native.restore.action', 'Restore connection')}
      >
        {t('native.restore.action', 'Restore connection')}
      </Button>
    </Panel>
  );
}

const styles = StyleSheet.create((theme) => {
  const sans = fontOf(theme.fontFamily.sans);
  const text = (size: 'sm' | 'base' | 'lg', color: string) => ({
    fontFamily: sans,
    fontSize: theme.fontSize[size],
    lineHeight: theme.lineHeight[size],
    color,
  });
  return {
    card: { gap: theme.spacing(4), padding: theme.spacing(4) },
    head: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(3) },
    badge: {
      width: 36,
      height: 36,
      borderRadius: 18,
      alignItems: 'center',
      justifyContent: 'center',
      backgroundColor: theme.colors.deep,
    },
    headText: { flex: 1, gap: 2 },
    title: { ...text('lg', theme.colors.hi), fontWeight: theme.fontWeight.semibold },
    meta: text('sm', theme.colors.dim),
    reason: { ...text('base', theme.colors.text), lineHeight: theme.lineHeightRelaxed.base },
  };
});
