import { liveDesktopConsent } from '@agimon-ai/po-core/native';
import type { WebPluginSlotProps } from '@agimon-ai/po-core/native';
import { useEffect } from 'react';

import { ApprovalEvidenceModal } from '../../_components/ApprovalEvidenceModal.native';
import { ApprovalReportSheet } from '../../_components/ApprovalReportSheet.native';
import { HomeApprovals } from '../../_components/HomeApprovals.native';
import { PinnedEvidencePreview } from '../../_components/PinnedEvidencePreview.native';
import { filterHomeApprovalsByWorkspace } from '../../_lib/approvalActivityModel';
import {
  answerApproval,
  ownComputerIds,
  refreshApprovals,
  refreshHomeRequest,
  startOwnComputerApprovals,
  useHomeApprovals,
  useHomeApprovalStatus,
} from '../../_lib/approvalActivityStore.native';
import { approvalSessionOpener } from '../../_lib/approvalNavigation';
import { useHomeRequest, type HomeRequestProps } from '../../_lib/useHomeRequest';

/** One queue of every open approval across the owner's computers; each answer goes to the session that asked. */
export function HomeApprovalsFill(props: WebPluginSlotProps & HomeRequestProps) {
  const { openSession, workspaceId, supportsSessionDestination } = props;
  const openApprovalSession = approvalSessionOpener(openSession, supportsSessionDestination);
  // Re-read each render: the shell re-renders Home as computers connect, pair and leave.
  const computers = ownComputerIds().join(',');
  useEffect(() => startOwnComputerApprovals(computers.split(',')), [computers]);
  const approvals = filterHomeApprovalsByWorkspace(useHomeApprovals(), workspaceId);
  const { offline, snapshotError } = useHomeApprovalStatus();
  const request = useHomeRequest(
    approvals,
    props.resolveHomeRequest,
    refreshHomeRequest,
    offline || snapshotError !== undefined,
  );
  return (
    <HomeApprovals
      liveSource={{ send: props.sendSessionFrame, replies: liveDesktopConsent.privateReplies }}
      renderArtifact={(sessionId, _path, card, pinIndex = 0) =>
        !card ? null : <PinnedEvidencePreview sessionId={sessionId} card={card} pinIndex={pinIndex} />
      }
      renderEvidence={(sessionId, { card, path, onClose }) => (
        <ApprovalEvidenceModal
          sessionId={sessionId}
          card={card}
          startPath={path ?? ''}
          onClose={onClose}
          {...(props.renderFilePreview ? { renderFilePreview: props.renderFilePreview } : {})}
        />
      )}
      renderReport={(sessionId, { card, onClose }) => (
        <ApprovalReportSheet
          sessionId={sessionId}
          card={card}
          onClose={onClose}
          {...(props.renderFilePreview ? { renderFilePreview: props.renderFilePreview } : {})}
        />
      )}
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
      {...(openApprovalSession ? { onOpenSession: openApprovalSession } : {})}
    />
  );
}
