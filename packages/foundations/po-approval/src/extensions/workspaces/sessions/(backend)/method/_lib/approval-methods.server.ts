/**
 * The person's answers from the Activity card. They run in the session's own server and reach only
 * that session's requests; Voice answers through its own route, and only `ask` requests.
 */
import type { PoApprovalFailureCode } from '@agimon-ai/po-core/approval';
import { defineServerMethod } from '@agimon-ai/po-core/serverPlugin';

import { ApprovalRequestError } from '../../../../../../dataTypes/approvalRootErrors';
import { approvalDecideMethod, approvalDismissMethod } from '../../../../../../schemas/approvalMethods';
import type { ApprovalSessionRoot } from '../../../../../../services/approvalSession/type';

async function answer(
  work: () => Promise<void>,
): Promise<{ ok: true } | { ok: false; message: string; code?: PoApprovalFailureCode }> {
  try {
    await work();
    return { ok: true };
  } catch (error) {
    // A stale or refused answer changes nothing; the card says why and shows the current state.
    const code = error instanceof ApprovalRequestError ? error.code : undefined;
    return { ok: false, message: error instanceof Error ? error.message : String(error), ...(code ? { code } : {}) };
  }
}

export function createApprovalDecideMethod(root: ApprovalSessionRoot) {
  return defineServerMethod(approvalDecideMethod, ({ id, revision, decision, feedback, liveReviewId }, caller) => {
    const session = root.current();
    return session === undefined
      ? {
          ok: false as const,
          message:
            root.translate?.('approval.error.sessionUnavailable', 'Approvals are not kept in this session.') ??
            'Approvals are not kept in this session.',
          code: 'unavailable' as const,
        }
      : answer(() =>
          decision === 'revokeReview'
            ? session.revokeReviewReceipt(id, revision, {
                hostOwner: !caller.accountRelayApproval && caller.hostOwner === true,
                channel: caller.interactiveChannel,
                signal: caller.signal,
              })
            : session.decide(id, revision, decision, feedback, {
                hostOwner: caller.hostOwner === true,
                channel: caller.interactiveChannel,
                ...(caller.connectionId ? { connectionId: caller.connectionId } : {}),
                ...(caller.signal ? { signal: caller.signal } : {}),
                ...(liveReviewId ? { liveReviewId } : {}),
                ...(caller.actor === undefined ? {} : { actor: caller.actor }),
              }),
        );
  });
}

export function createApprovalDismissMethod(root: ApprovalSessionRoot) {
  return defineServerMethod(approvalDismissMethod, ({ id }) => {
    const session = root.current();
    return session === undefined
      ? {
          ok: false as const,
          message:
            root.translate?.('approval.error.sessionUnavailable', 'Approvals are not kept in this session.') ??
            'Approvals are not kept in this session.',
          code: 'unavailable' as const,
        }
      : answer(() => session.dismiss(id));
  });
}
