import { type WebPluginSlotProps } from '@agimon-ai/po-core/web';

import { HomeFeedback } from '../../_components/HomeFeedback';
import { presentation, useHomeFeedback } from '../../_lib/feedbackActivityStore';

export function HomeFeedbackFill(props: WebPluginSlotProps) {
  const items = useHomeFeedback().map(({ sessionId, card }) => ({
    ...presentation.item(sessionId, card),
    origin: [card.workspaceName, card.sessionName ?? sessionId].filter(Boolean).join(' · '),
    ...(props.openSession ? { onOpenSession: () => props.openSession?.(sessionId) } : {}),
  }));
  return <HomeFeedback items={items} {...presentation.actions} />;
}
