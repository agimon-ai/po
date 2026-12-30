import type { ApprovalCardWire } from '../../types/approvalActivity';

/** Only allowlisted card metadata may reach a read-only recipient. */
export function projectApprovalCard<T extends ApprovalCardWire>(
  card: T,
  sessionId: string,
  isOwner: boolean,
  canInteract: boolean,
) {
  const eligibleAuthority = card.ownerOnly === true ? 'owner' : 'interacting-member';
  const authorized = isOwner || (eligibleAuthority === 'interacting-member' && canInteract);
  const access = { eligibleAuthority, canDecide: authorized, canInspectEvidence: authorized } as const;
  if (authorized) return { ...card, ...access };
  const { id, toolCallId, operation, requirement, revision, state, title, summary } = card;
  return {
    id,
    toolCallId,
    operation,
    requirement,
    revision,
    state,
    title,
    summary,
    sessionId,
    ...(card.source === undefined ? {} : { source: card.source }),
    ...(card.ownerOnly === true ? { ownerOnly: true as const } : {}),
    ...(card.sessionGone === true ? { sessionGone: true as const } : {}),
    ...access,
  };
}
