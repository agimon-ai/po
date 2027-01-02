import { type WebPluginSlotProps } from '@agimon-ai/po-core/web';
import { useEffect, useState } from 'react';

import { HomeFeedback } from '../../_components/HomeFeedback';
import { presentation, useHomeFeedback } from '../../_lib/feedbackActivityStore';
import { FeedbackReviewFill, type ReviewProps } from './FeedbackReviewFill';

export function HomeFeedbackFill(props: WebPluginSlotProps & ReviewProps) {
  const { requestIntent, onRequestConsumed, resolveHomeRequest } = props;
  const [selected, setSelected] = useState(requestIntent);
  if (requestIntent && requestIntent !== selected) setSelected(requestIntent);
  useEffect(() => {
    if (requestIntent) onRequestConsumed?.();
  }, [requestIntent, onRequestConsumed]);
  const target = requestIntent ?? selected;
  const items = useHomeFeedback().map(({ sessionId, card }) => ({
    ...presentation.item(sessionId, card),
    origin: [card.workspaceName, card.sessionName ?? sessionId].filter(Boolean).join(' · '),
    ...(props.openSession ? { onOpenSession: () => props.openSession?.(sessionId) } : {}),
  }));
  if (target?.requestId)
    return <FeedbackReviewFill key={JSON.stringify(target)} target={target} resolve={resolveHomeRequest} />;
  return <HomeFeedback items={items} {...presentation.actions} />;
}
