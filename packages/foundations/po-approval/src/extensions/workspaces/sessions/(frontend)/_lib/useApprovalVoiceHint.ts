import { useSyncExternalStore } from 'react';

import type { ApprovalActivitySectionProps } from '../_components/ApprovalActivitySection.types';

type Voice = ApprovalActivitySectionProps['voice'];

export function armedVoiceCard(approvals: ApprovalActivitySectionProps['approvals'], voice: Voice) {
  const pending = approvals.filter((card) => card.state === 'pending');
  const card = pending.length === 1 ? pending[0] : undefined;
  if (
    !voice ||
    !card ||
    card.sessionGone ||
    card.canDecide === false ||
    card.requirement !== 'ask' ||
    card.operation.kind === 'escalation' ||
    card.operation.kind === 'review'
  )
    return;
  const identity = voice.card;
  if (
    card.id !== identity.approvalId ||
    card.revision !== identity.revision ||
    (card.sessionId && card.sessionId !== identity.sessionId)
  )
    return;
  return voice.sources.some((source) => source.isActive(identity)) ? card : undefined;
}

export function useApprovalVoiceHint(approvals: ApprovalActivitySectionProps['approvals'], voice: Voice) {
  const subscribe = (listener: () => void) => {
    const stops = voice?.sources.map((source) => source.subscribe(listener)) ?? [];
    return () => {
      for (const stop of stops) stop();
    };
  };
  const read = () => armedVoiceCard(approvals, voice);
  return useSyncExternalStore(subscribe, read, read);
}
