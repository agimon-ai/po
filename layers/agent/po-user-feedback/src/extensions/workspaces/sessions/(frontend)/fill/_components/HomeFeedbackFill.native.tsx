import { type WebPluginSlotProps } from '@agimon-ai/po-core/native';
import { useEffect } from 'react';

import { HomeFeedback } from '../../_components/HomeFeedback.native';
import {
  presentation,
  useHomeFeedback,
  ownComputerIds,
  startOwnComputerFeedback,
} from '../../_lib/feedbackActivityStore.native';

export function HomeFeedbackFill(props: WebPluginSlotProps) {
  const computers = ownComputerIds().join(',');
  useEffect(() => startOwnComputerFeedback(computers.split(',')), [computers]);
  const items = useHomeFeedback().map(({ sessionId, card }) => ({
    ...presentation.item(sessionId, card),
    origin: [card.workspaceName, card.sessionName ?? sessionId].filter(Boolean).join(' · '),
    ...(props.openSession ? { onOpenSession: () => props.openSession?.(sessionId) } : {}),
  }));
  return <HomeFeedback items={items} {...presentation.actions} />;
}
