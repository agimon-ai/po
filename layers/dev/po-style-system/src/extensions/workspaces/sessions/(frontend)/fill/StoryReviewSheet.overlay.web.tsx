import { defineFill, useT, type WebPluginSlotProps } from '@agimon-ai/po-core/web';
import { Button, Dialog, DialogContent, DialogTitle } from '@agimon-ai/po-web-components';

import { StoryReviewSheet } from '../_components/StoryReviewSheet';
import { closeStoryReview, useReviewTarget, type ReviewTarget } from '../_lib/storyReviewOverlay';
import { useReviewSheet } from '../_lib/storyReviewSheet';
import * as store from '../_lib/storyReviewStore';
function Review({
  target,
  row,
  refresh,
  host,
}: {
  target: ReviewTarget;
  row: store.StoryReviewDetail;
  refresh: () => Promise<void>;
  host: WebPluginSlotProps;
}) {
  const model = useReviewSheet(store, target, row, refresh, host, useT());
  return <StoryReviewSheet {...model} />;
}
function Overlay(host: WebPluginSlotProps) {
  const target = useReviewTarget(host.sessionId);
  const { items, refresh, loading, error } = store.useStoryReviews(target?.sessionId, host.ownerLiveStatus);
  if (!target) return null;
  const row = items.find((item) => item.reviewId === target.reviewId);
  const content = row ? (
    <Review key={JSON.stringify(target)} target={target} row={row} refresh={refresh} host={host} />
  ) : (
    <Button disabled={loading} onClick={() => void refresh()}>
      {loading ? 'Loading review…' : (error ?? 'Review unavailable') + ' · Retry'}
    </Button>
  );
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) closeStoryReview();
      }}
    >
      <DialogContent className="w-full max-w-5xl overflow-y-auto" aria-describedby={undefined}>
        <DialogTitle className="sr-only">Story review</DialogTitle>
        {content}
      </DialogContent>
    </Dialog>
  );
}
export default defineFill({ component: Overlay });
