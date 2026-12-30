import { useT } from '@agimon-ai/po-core/native';
import { Button, fontOf } from '@agimon-ai/po-native-components';
import type { OutboxItem } from '@agimon-ai/po-web-dashboard/core';
import { Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

export interface OfflineOutboxStripProps {
  items: readonly OutboxItem[];
  onReplace?: (item: OutboxItem) => void;
  onCancel?: (clientRequestId: string) => void;
}

/**
 * Displays text-only prompts explicitly queued for delivery once the session reconnects.
 * Active draining/uncertain items never expose a silent local cancel control.
 */
export function OfflineOutboxStrip({ items, onCancel, onReplace }: OfflineOutboxStripProps) {
  const t = useT();
  if (items.length === 0) return null;

  const outboxLabel = (item: OutboxItem) => {
    if (item.status === 'draining') {
      return { text: t('nativeDashboard.composer.outboxSending', 'Sending…'), tone: 'blue' as const };
    }
    if (item.status === 'uncertain') {
      return { text: t('nativeDashboard.composer.outboxChecking', 'Checking delivery…'), tone: 'yellow' as const };
    }
    if (item.status === 'paused') {
      const reason =
        item.pauseReason === 'expired'
          ? t('nativeDashboard.composer.outboxPausedExpired', 'Paused · expired before reconnect')
          : item.pauseReason === 'conflict'
            ? t('nativeDashboard.composer.outboxPausedConflict', 'Paused · delivery conflict')
            : item.pauseReason === 'revoked'
              ? t('nativeDashboard.composer.outboxPausedRevoked', 'Paused · session access changed')
              : item.pauseReason === 'unsupported'
                ? t('nativeDashboard.composer.outboxPausedUnsupported', 'Paused · host requires online send')
                : t('nativeDashboard.composer.outboxPaused', 'Paused · review before retrying');
      return { text: reason, tone: 'red' as const };
    }
    return { text: t('nativeDashboard.composer.outboxQueued', 'Queued · sends when online'), tone: 'dim' as const };
  };

  return (
    <View style={styles.outbox} testID="composer-offline-outbox">
      <View style={styles.outboxHeader}>
        <Text style={styles.outboxHeading}>
          {items.length === 1
            ? t('nativeDashboard.composer.outboxHeadingOne', '1 message waiting to send when online')
            : t('nativeDashboard.composer.outboxHeadingOther', '{count} messages waiting to send when online', {
                count: String(items.length),
              })}
        </Text>
        <Text style={styles.outboxScope}>{t('nativeDashboard.composer.outboxScope', 'Offline queue')}</Text>
      </View>
      {items.map((item, index) => {
        const badge = outboxLabel(item);
        const canCancel = onCancel !== undefined && (item.status === 'queued' || item.status === 'paused');
        return (
          <View
            key={item.clientRequestId}
            style={[styles.outboxRow, index > 0 && styles.outboxRowDivider]}
            testID={`offline-outbox-item-${item.status}`}
          >
            <View style={styles.outboxBody}>
              <Text style={styles.outboxMessage} numberOfLines={2}>
                {item.message}
              </Text>
              <Text style={styles.outboxStatus(badge.tone)}>{badge.text}</Text>
            </View>
            {onReplace && item.status === 'queued' && !item.dispatchedOnce && item.expiresAt > Date.now() ? (
              <Button variant="ghost" size="sm" onPress={() => onReplace(item)}>
                {t('nativeDashboard.composer.replace', 'Replace')}
              </Button>
            ) : null}
            {canCancel ? (
              <Button
                variant="ghost"
                size="sm"
                onPress={() => onCancel(item.clientRequestId)}
                accessibilityLabel={t('nativeDashboard.composer.outboxCancel', 'Cancel')}
              >
                <Text style={styles.outboxCancelText}>{t('nativeDashboard.composer.outboxCancel', 'Cancel')}</Text>
              </Button>
            ) : null}
          </View>
        );
      })}
    </View>
  );
}

const styles = StyleSheet.create((theme) => {
  const sans = fontOf(theme.fontFamily.sans);
  return {
    outbox: {
      borderRadius: 14,
      borderWidth: 1,
      borderColor: theme.colors['border-soft'],
      backgroundColor: theme.colors.deep,
      overflow: 'hidden',
    },
    outboxHeader: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      paddingHorizontal: theme.spacing(3),
      paddingVertical: theme.spacing(2),
      borderBottomWidth: 1,
      borderBottomColor: theme.colors['border-soft'],
    },
    outboxHeading: {
      fontFamily: sans,
      fontSize: theme.fontSize.xs,
      lineHeight: theme.lineHeight.xs,
      fontWeight: theme.fontWeight.medium,
      color: theme.colors.dim,
    },
    outboxScope: {
      fontFamily: sans,
      fontSize: theme.fontSize.xs,
      lineHeight: theme.lineHeight.xs,
      color: theme.colors.faint,
    },
    outboxRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: theme.spacing(2),
      paddingHorizontal: theme.spacing(3),
      paddingVertical: theme.spacing(2.5),
    },
    outboxRowDivider: {
      borderTopWidth: 1,
      borderTopColor: theme.colors['border-soft'],
    },
    outboxBody: { flex: 1, gap: 2 },
    outboxMessage: {
      fontFamily: sans,
      fontSize: theme.fontSize.sm,
      lineHeight: theme.lineHeight.sm,
      color: theme.colors.text,
    },
    outboxStatus: (tone: 'dim' | 'blue' | 'yellow' | 'red') => ({
      fontFamily: sans,
      fontSize: theme.fontSize.xs,
      lineHeight: theme.lineHeight.xs,
      color:
        tone === 'blue'
          ? theme.colors.blue
          : tone === 'yellow'
            ? theme.colors.yellow
            : tone === 'red'
              ? theme.colors.red
              : theme.colors.dim,
    }),
    outboxCancelText: {
      fontFamily: sans,
      fontSize: theme.fontSize.xs,
      lineHeight: theme.lineHeight.xs,
      fontWeight: theme.fontWeight.medium,
      color: theme.colors.dim,
    },
  };
});
