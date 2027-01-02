import { useT, type WebPluginSlotProps } from '@agimon-ai/po-core/native';
import { EmptyState, LoadingState } from '@agimon-ai/po-native-components';
import { useMemo } from 'react';

import { applyAnswers } from '../../_lib/approvalActivityModel';
import {
  refreshHomeRequest,
  useApprovalActivity,
  useApprovalSnapshotError,
  useHomeApprovalStatus,
} from '../../_lib/approvalActivityStore.native';
import { useHomeRequest } from '../../_lib/useHomeRequest';
import { ApprovalActivityFill } from './ApprovalActivityFill.native';

type Target = NonNullable<WebPluginSlotProps['reviewTarget']>;

const pendingStatus = (_sessionId: string, requestId: string, pending: readonly string[] = []) =>
  pending.includes(requestId) ? ('pending' as const) : ('resolved-elsewhere' as const);

/** The Approval group, or the one request a direct review opened. */
export function ApprovalActivityEntry(props: WebPluginSlotProps) {
  const { sessionId, reviewTarget } = props;
  return sessionId !== null && reviewTarget?.kind === 'approval' ? (
    <ApprovalReview {...props} sessionId={sessionId} target={reviewTarget} />
  ) : (
    <ApprovalActivityFill {...props} />
  );
}

/**
 * Reads the host's saved requests, so it needs no transcript card and never wakes the session. Only the exact
 * request and revision opens, and it is answered through the same card as anywhere else.
 */
function ApprovalReview({ target, ...props }: WebPluginSlotProps & { sessionId: string; target: Target }) {
  const t = useT();
  const { sessionId } = props;
  const { id, revision } = target;
  const { approvals, answers } = useApprovalActivity(sessionId);
  const snapshotError = useApprovalSnapshotError(sessionId);
  const { offline } = useHomeApprovalStatus();
  const intent = useMemo(() => ({ sessionId, requestId: id, revision }), [sessionId, id, revision]);
  const request = useHomeRequest(
    applyAnswers(approvals, answers).map((card) => ({ sessionId, card })),
    pendingStatus,
    refreshHomeRequest,
    offline || snapshotError !== undefined,
    intent,
  );
  const { focus } = request;
  if (!focus || focus.loading)
    return <LoadingState size="compact" label={t('approval.ui.checkingRequest', 'Checking this request…')} />;
  const only = request.approvals[0]?.card;
  if (only) return <ApprovalActivityFill {...props} reviewTarget={undefined} only={only} />;
  if (focus.status === 'resolved-elsewhere')
    return <EmptyState size="compact" title={t('approval.ui.resolved', 'Request resolved')} />;
  return (
    <EmptyState
      size="compact"
      title={
        focus.changed
          ? t('approval.ui.requestChangedReopen', 'This request changed. Go back and open the latest version.')
          : t('approval.ui.requestUnavailable', 'This request is unavailable.')
      }
      action={{ label: t('approval.ui.retry', 'Retry'), onAction: focus.retry }}
    />
  );
}
