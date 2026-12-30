import { type WebPluginSlotProps } from '@agimon-ai/po-core/web';

import { FeedbackQueue } from '../../_components/FeedbackQueue';
import { presentation, refreshFeedback, useFeedbackActivity } from '../../_lib/feedbackActivityStore';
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
