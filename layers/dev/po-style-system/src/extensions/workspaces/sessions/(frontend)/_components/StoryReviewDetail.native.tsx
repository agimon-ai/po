import { useT } from '@agimon-ai/po-core/native';
import { Button } from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import type { ReviewDetailProps } from '../../../../../types/reviewDetail';
import type { StoryReviewDetail as StoryReviewRow } from '../../../../../types/storyReviewApi';
import { matchStoryReviews } from '../_lib/storyReviewDetail';
import { useReviewSheet } from '../_lib/storyReviewSheet';
import * as store from '../_lib/storyReviewStore.native';
import { StoryReviewSheet } from './StoryReviewSheet.native';

function StoryReviewDetailItem({
  sessionId,
  row,
  frameId,
  refresh,
}: {
  sessionId: string;
  row: StoryReviewRow;
  frameId?: string;
  refresh: () => Promise<void>;
}) {
  const model = useReviewSheet(store, { sessionId, reviewId: row.reviewId, frameId }, row, refresh, {}, useT());
  return <StoryReviewSheet {...model} />;
}

export function StoryReviewDetail({ sessionId, fingerprints }: ReviewDetailProps) {
  const t = useT();
  const { items, refresh, loading, error } = store.useStoryReviews(sessionId);
  const matches = matchStoryReviews(items, fingerprints);

  if (matches.length === 0) {
    if (loading) {
      return <Text style={styles.status}>{t('styleSystem.ui.loadingStoryReview', 'Loading story review…')}</Text>;
    }
    if (error) {
      return (
        <Button variant="outline" size="sm" onPress={() => void refresh()}>
          {`${error} · ${t('styleSystem.ui.retry', 'Retry')}`}
        </Button>
      );
    }
    return null;
  }

  return (
    <View style={styles.stack}>
      {matches.map(({ row, frameId }) => (
        <StoryReviewDetailItem
          key={`${row.reviewId}:${frameId ?? ''}`}
          sessionId={sessionId}
          row={row}
          frameId={frameId}
          refresh={refresh}
        />
      ))}
    </View>
  );
}

const styles = StyleSheet.create((t: PoNativeTheme) => ({
  stack: { gap: t.spacing(3) },
  status: { fontSize: t.fontSize.sm, color: t.colors.dim },
}));
