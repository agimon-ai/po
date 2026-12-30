import { liveDesktopConsent } from '@agimon-ai/po-core/web';
import type { WebPluginSlotProps } from '@agimon-ai/po-core/web';

import { HomeApprovals } from '../../_components/HomeApprovals';
import { PinnedEvidencePreview } from '../../_components/PinnedEvidencePreview';
import { filterHomeApprovalsByWorkspace } from '../../_lib/approvalActivityModel';
import {
  answerApproval,
  refreshApprovals,
  refreshHomeRequest,
  useHomeApprovals,
  useHomeApprovalStatus,
} from '../../_lib/approvalActivityStore';
import { useHomeRequest, type HomeRequestProps } from '../../_lib/useHomeRequest';

/** Every session's open approvals on Home; each answer goes to the session that asked. */
export function HomeApprovalsFill(props: WebPluginSlotProps & HomeRequestProps) {
  const { openSession, workspaceId } = props;
  const approvals = filterHomeApprovalsByWorkspace(useHomeApprovals(), workspaceId);
  const { offline, snapshotError } = useHomeApprovalStatus();
  const request = useHomeRequest(
    approvals,
    props.resolveHomeRequest,
    refreshHomeRequest,
    offline || snapshotError !== undefined,
    props.requestIntent,
    props.onRequestConsumed,
  );
  return (
    <HomeApprovals
      liveSource={{ send: props.sendSessionFrame, replies: liveDesktopConsent.privateReplies }}
      renderArtifact={(sessionId, _path, card, pinIndex = 0) =>
        !card ? null : <PinnedEvidencePreview sessionId={sessionId} card={card} pinIndex={pinIndex} />
      }
      {...request}
      offline={offline}
      {...(snapshotError ? { snapshotError } : {})}
      onRetry={() => void refreshApprovals()}
      onDecide={({ sessionId, card }, decision, feedback, liveReviewId) => {
        return answerApproval(
          sessionId,
          card.id,
          'decide',
          {
            id: card.id,
            revision: card.revision,
            decision,
            ...(decision === 'approve' && liveReviewId ? { liveReviewId } : {}),
            ...(feedback === undefined ? {} : { feedback }),
          },
          { optimistic: false },
        );
      }}
      onDismiss={({ sessionId, card }) =>
        void answerApproval(sessionId, card.id, 'dismiss', { id: card.id, revision: card.revision })
      }
      {...(openSession ? { onOpenSession: openSession } : {})}
    />
  );
}
