import { defineFill, useT, type WebPluginSlotProps } from '@agimon-ai/po-core/native';
import { Button, Sheet, SheetBody, SheetContent, SheetHeader, SheetTitle } from '@agimon-ai/po-native-components';

import { StoryReviewSheet } from '../_components/StoryReviewSheet.native';
import { closeStoryReview, useReviewTarget, type ReviewTarget } from '../_lib/storyReviewOverlay';
import { useReviewSheet } from '../_lib/storyReviewSheet';
import * as store from '../_lib/storyReviewStore.native';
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
    <Button disabled={loading} onPress={() => void refresh()}>
      {loading ? 'Loading review…' : (error ?? 'Review unavailable') + ' · Retry'}
    </Button>
  );
  return (
    <Sheet
      open
      onOpenChange={(open) => {
        if (!open) closeStoryReview();
      }}
    >
      <SheetContent>
        <SheetHeader closeLabel="Close review">
          <SheetTitle>Story review</SheetTitle>
        </SheetHeader>
        <SheetBody>{content}</SheetBody>
      </SheetContent>
    </Sheet>
  );
}
export default defineFill({ component: Overlay });
