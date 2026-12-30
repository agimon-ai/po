import { useT } from '@agimon-ai/po-core/native';
import { Button, ChevronRightIcon, fontOf, ShieldIcon } from '@agimon-ai/po-native-components';
import { Text } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

/** One line above the composer naming what waits; a tap opens it in Activity. */
export function ApprovalAttentionRow({ title, onPress }: { title: string; onPress: () => void }) {
  const t = useT();
  const review = t('approval.ui.reviewRequest', 'Review');
  return (
    <Button
      variant="outline"
      size="card"
      testID="approval-open-sheet"
      accessibilityLabel={`${review}: ${title}`}
      style={styles.attention}
      onPress={onPress}
    >
      <ShieldIcon size={18} color="yellow" />
      <Text numberOfLines={2} style={styles.attentionTitle}>
        {title}
      </Text>
      <Text style={styles.attentionAction}>{review}</Text>
      <ChevronRightIcon size={16} color="green" />
    </Button>
  );
}

const styles = StyleSheet.create((theme) => ({
  // The composer's own side inset, so the row lines up with the input below it.
  attention: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: theme.spacing(2),
    marginHorizontal: theme.spacing(3),
    marginTop: theme.spacing(2),
    backgroundColor: theme.colors.panel,
  },
  attentionTitle: {
    flex: 1,
    minWidth: 0,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontWeight: theme.fontWeight.semibold,
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
    color: theme.colors.hi,
  },
  attentionAction: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontWeight: theme.fontWeight.semibold,
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
    color: theme.colors.green,
  },
}));
