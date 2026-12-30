import { type WebPluginSlotProps } from '@agimon-ai/po-core/native';

import { FeedbackQueue } from '../../_components/FeedbackQueue.native';
import { presentation, refreshFeedback, useFeedbackActivity } from '../../_lib/feedbackActivityStore.native';
import { useActivityItems } from '../../_lib/feedbackPresentation';

export function FeedbackActivityFill(props: WebPluginSlotProps) {
  const { cards, snapshotError } = useFeedbackActivity(props.sessionId);
  const items = useActivityItems(
    cards.map((card) => presentation.item(props.sessionId ?? '', card)),
    props.transcriptEntry,
  );
  if (cards.length && !items.length && !snapshotError) return null;
  return (
    <FeedbackQueue
      items={items}
      snapshotError={snapshotError}
      onRetry={() => void refreshFeedback(props.sessionId)}
      {...presentation.actions}
    />
  );
}
