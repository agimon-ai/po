import { Text } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { AlertIcon } from '../icons/icons';
import { fontOf } from '../lib/fonts';
import { Button } from './Button';
import { Panel } from './Panel';

/** A quiet explanation with an optional text action, without live activity. */
export function InfoStrip({
  message,
  actionLabel,
  onAction,
  dismissLabel,
  onDismiss,
}: {
  message: string;
  actionLabel?: string;
  onAction?: () => void;
  dismissLabel?: string;
  onDismiss?: () => void;
}) {
  return (
    <Panel style={styles.strip}>
      <AlertIcon size={16} color="dim" />
      <Text style={styles.text}>{message}</Text>
      {onAction && actionLabel ? (
        <Button variant="ghost" style={styles.action} onPress={onAction}>
          {actionLabel}
        </Button>
      ) : null}
      {onDismiss && dismissLabel ? (
        <Button variant="ghost" style={styles.action} onPress={onDismiss}>
          {dismissLabel}
        </Button>
      ) : null}
    </Panel>
  );
}
const styles = StyleSheet.create((theme) => ({
  strip: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2), padding: theme.spacing(3) },
  text: {
    flex: 1,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    color: theme.colors.dim,
  },
  action: { minHeight: 44, minWidth: 44 },
}));
