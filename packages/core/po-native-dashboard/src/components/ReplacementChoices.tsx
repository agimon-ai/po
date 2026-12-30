import { useT } from '@agimon-ai/po-core/native';
import { Button, fontOf, InfoStrip } from '@agimon-ai/po-native-components';
import { Text } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

export function OriginalMessage({ message }: { message: string }) {
  const t = useT();
  return (
    <>
      <Text style={styles.hint}>{t('nativeDashboard.composer.original', 'Original message')}</Text>
      <Text style={styles.hint} numberOfLines={3}>
        {message}
      </Text>
    </>
  );
}

export function ReplacementChoices({ resolve }: { resolve: (choice: 'restore-original' | 'keep-draft') => void }) {
  const t = useT();
  return (
    <>
      <InfoStrip
        message={t(
          'nativeDashboard.composer.edited',
          'You edited the draft. Restore only the original message to its place in the queue? Your edits will stay here.',
        )}
      />
      <Button variant="primary" onPress={() => resolve('restore-original')}>
        {t('nativeDashboard.composer.restore', 'Restore original to queue')}
      </Button>
      <Button variant="ghost" onPress={() => resolve('keep-draft')}>
        {t('nativeDashboard.composer.keep', 'Keep draft only')}
      </Button>
    </>
  );
}

const styles = StyleSheet.create((theme) => ({
  hint: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.xs,
    lineHeight: theme.lineHeight.xs,
    color: theme.colors.dim,
    paddingHorizontal: theme.spacing(1),
  },
}));
