import { useT } from '@agimon-ai/po-core/native';
import { SectionLabel } from '@agimon-ai/po-native-components';
import { View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { FeedbackQueue } from './FeedbackQueue.native';
import type { FeedbackQueueProps } from './FeedbackQueue.types';

export function HomeFeedback(props: FeedbackQueueProps) {
  const t = useT();
  if (props.items.length === 0) return null;
  return (
    <View style={styles.section}>
      <SectionLabel>{t('userFeedback.cards.title', 'Questions')}</SectionLabel>
      <FeedbackQueue {...props} />
    </View>
  );
}
const styles = StyleSheet.create((theme) => ({ section: { gap: theme.spacing(3) } }));
