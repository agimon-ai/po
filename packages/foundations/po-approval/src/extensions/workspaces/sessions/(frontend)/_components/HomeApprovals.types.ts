import type { ReactNode } from 'react';

import type { ApprovalCardWire } from '../../../../../types/approvalActivity';
import type { HomeApproval } from '../_lib/approvalActivityModel';
import type { LiveSource } from '../_lib/liveReview';
import type { ApprovalQueueProps, ApprovalViewerRequest } from './ApprovalActivitySection.types';

export interface HomeApprovalsProps {
  liveSource?: Omit<LiveSource, 'sessionId'>;
  approvals: readonly HomeApproval[];
  attention?: { rows: readonly HomeApproval[]; review: (row: HomeApproval) => void };
  focus?: {
    status: 'pending' | 'resolved-elsewhere' | 'unavailable';
    back: () => void;
    requestKey?: string;
    loading?: boolean;
    changed?: boolean;
    retry?: () => void;
  };
  offline?: boolean;
  snapshotError?: string;
  onRetry?: () => void;
  onStatusNotice?: (note: string) => void;
  renderArtifact?: (sessionId: string, path: string, card?: ApprovalCardWire, pinIndex?: number) => ReactNode;
  /** A full-screen evidence viewer for the session that asked; replaces the inline preview sheet. */
  renderEvidence?: (sessionId: string, request: ApprovalViewerRequest) => ReactNode;
  /** A full-screen pinned report viewer for the session that asked; adds a Report button to the card. */
  renderReport?: (sessionId: string, request: ApprovalViewerRequest) => ReactNode;
  onDecide: (
    approval: HomeApproval,
    decision: 'approve' | 'deny',
    feedback?: string,
    liveReviewId?: string,
  ) => void | Promise<string | undefined>;
  onDismiss: (approval: HomeApproval) => void;
  /** Absent on hosts that cannot open a session; the card then offers no link. */
  onOpenSession?: (sessionId: string) => void;
  /** Stories only. */
  startAt?: ApprovalQueueProps['startAt'];
  startCard?: ApprovalQueueProps['startCard'];
}
