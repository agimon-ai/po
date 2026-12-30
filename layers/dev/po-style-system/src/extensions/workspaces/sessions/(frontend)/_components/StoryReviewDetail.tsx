import { useT } from '@agimon-ai/po-core/web';
import { Button } from '@agimon-ai/po-web-components';

import type { ReviewDetailProps } from '../../../../../types/reviewDetail';
import type { StoryReviewDetail as StoryReviewRow } from '../../../../../types/storyReviewApi';
import { matchStoryReviews } from '../_lib/storyReviewDetail';
import { useReviewSheet } from '../_lib/storyReviewSheet';
import * as store from '../_lib/storyReviewStore';
import { StoryReviewSheet } from './StoryReviewSheet';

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
      return <p className="text-sm text-po-dim">{t('styleSystem.ui.loadingStoryReview', 'Loading story review…')}</p>;
    }
    if (error) {
      return (
        <Button variant="outline" size="sm" onClick={() => void refresh()}>
          {`${error} · ${t('styleSystem.ui.retry', 'Retry')}`}
        </Button>
      );
    }
    return null;
  }

  return (
    <div className="flex flex-col gap-3">
      {matches.map(({ row, frameId }) => (
        <StoryReviewDetailItem
          key={`${row.reviewId}:${frameId ?? ''}`}
          sessionId={sessionId}
          row={row}
          frameId={frameId}
          refresh={refresh}
        />
      ))}
    </div>
  );
}
