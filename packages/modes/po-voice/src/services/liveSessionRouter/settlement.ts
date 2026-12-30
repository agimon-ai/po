import { observeApprovalSettlement, type PoApprovalService } from '@agimon-ai/po-core/approval';

import { approvalPin } from './guard';

export interface LiveFence {
  sessionId: string;
  liveFenceId: string;
  firstDeadlineAt: number;
  signal: AbortSignal;
  service: PoApprovalService | undefined;
  revalidate(): Promise<boolean>;
}

export async function settleAction<T>(
  fence: LiveFence,
  path: 'computer' | 'browse',
  kind: string,
  action: unknown,
  dispatch: (authorizedAt?: number) => Promise<T>,
) {
  const { service, sessionId, liveFenceId, firstDeadlineAt } = fence;
  if (
    !service ||
    !service.decisionStatus ||
    !service.withdraw ||
    !service.listDecisions ||
    !service.grantDecisionStatus ||
    !service.commitHookGrants ||
    !service.expireHookGrantsByApprovalIds ||
    !service.markLiveSettlementDelivered ||
    !(await fence.revalidate())
  )
    return { status: 'cancelled' } as const;
  const operationName = path === 'computer' ? 'live_desktop.high_impact_act' : 'live_desktop.high_impact_browse_act';
  const grant = {
    sessionId,
    owner: 'desktop',
    operationName,
    pin: await approvalPin([liveFenceId, firstDeadlineAt, operationName, kind, action]),
  };
  if (fence.signal.aborted || Date.now() >= firstDeadlineAt) return { status: 'cancelled' } as const;
  const { id: approvalId } = await service.submit({
    sessionId,
    toolCallId: liveFenceId,
    requirement: 'human',
    operation: { kind: 'grant', name: operationName },
    description: {
      title: 'Approve Live Desktop action',
      summary:
        'Allow one ' + path + ' ' + kind + ' on the current approved target. Check the active window before approving.',
      ownerOnly: true,
    },
    input: { formatVersion: 2, grant, settlementOwner: 'live-router', liveFenceId, liveExpiresAt: firstDeadlineAt },
  });
  return observeApprovalSettlement({
    ...fence,
    service,
    keys: [{ ...grant, approvalId }],
    dispatch: async () => {
      if (path !== 'computer') return dispatch();
      const decision = await service.decisionStatus?.(approvalId);
      if (!decision || decision.liveFenceId !== liveFenceId || !decision.decidedAt)
        throw new Error('Missing Live approval time.');
      return dispatch(decision.decidedAt);
    },
  });
}
