import type { ReactNode } from 'react';

import type { ApprovalCardWire } from '../../../../../types/approvalActivity';
import type { ApprovalVoiceCard, ApprovalVoiceHintSource } from '../../../../../types/voiceHint';
import type { LiveSource } from '../_lib/liveReview';

export interface ApprovalHandoff {
  transient: boolean;
  busy?: (card: ApprovalCardWire) => boolean;
  transfer: (card: ApprovalCardWire) => void;
  feedback: (card: ApprovalCardWire) => string;
  setFeedback: (card: ApprovalCardWire, text: string) => void;
  pause: (reason: 'editing' | 'evidence' | 'preview', active: boolean) => void;
}

/** What a full-screen evidence or report viewer needs from the card that opened it. */
export interface ApprovalViewerRequest {
  readonly card: ApprovalCardWire;
  /** Evidence only: the listed file the person tapped. */
  readonly path?: string;
  /** Returns to the request; decisions stay on the card. */
  readonly onClose: () => void;
}

export interface ApprovalActivitySectionProps {
  liveSource?: LiveSource | undefined;
  handoff?: ApprovalHandoff | undefined;
  compacting?: boolean;
  /** The cards with the person's answers already applied, so an answer shows before the server confirms. */
  approvals: readonly ApprovalCardWire[];
  /** Legacy session-level error fallback. */
  error?: string;
  /** Per-card decision refusal messages keyed by cardId. */
  cardErrors?: Readonly<Record<string, string>>;
  /** True when the host connection is known to be offline; disables Approve/Reject and shows reconnect banner. */
  offline?: boolean;
  /** Transient snapshot refresh error (non-offline); cached evidence stays actionable with Retry. */
  snapshotError?: string;
  /** Manual refresh action for offline or transient refresh banners. */
  onRetry?: () => void;
  /** Called on confirmed resolution so last-card confirmation can outlive the unmounting queue. */
  onStatusNotice?: (note: string) => void;
  /** Shown on `ask` requests while a voice surface can take the answer. */
  voice?: { card: ApprovalVoiceCard; sources: readonly ApprovalVoiceHintSource[] };
  renderArtifact?: (path: string, card?: ApprovalCardWire, pinIndex?: number) => ReactNode;
  /** A full-screen evidence viewer with navigation across the card's files. Replaces the inline preview sheet. */
  renderEvidence?: (request: ApprovalViewerRequest) => ReactNode;
  /** A full-screen viewer for the card's pinned HTML report; the card shows a Report button when set. */
  renderReport?: (request: ApprovalViewerRequest) => ReactNode;
  /** Resolves to a refusal message or undefined when the decision is recorded. */
  onDecide: (
    card: ApprovalCardWire,
    decision: 'approve' | 'deny',
    feedback?: string,
    liveReviewId?: string,
  ) => void | Promise<string | undefined>;
  onDismiss: (card: ApprovalCardWire) => void;
}

/** One request in a queue, with what the surface around it knows: where it came from and how to get there. */
export interface ApprovalQueueItem {
  liveSource?: LiveSource | undefined;
  readonly key: string;
  readonly voiceHint?: string;
  readonly card: ApprovalCardWire;
  /** Card-scoped decision error; never shared across cards or sessions. */
  readonly error?: string;
  /** Home only: the session and workspace that asked. */
  readonly origin?: string;
  readonly onOpenSession?: () => void;
  readonly renderArtifact?: (path: string, card?: ApprovalCardWire, pinIndex?: number) => ReactNode;
  readonly renderEvidence?: (request: ApprovalViewerRequest) => ReactNode;
  readonly renderReport?: (request: ApprovalViewerRequest) => ReactNode;
}

export interface ApprovalQueueProps<T extends ApprovalQueueItem = ApprovalQueueItem> {
  handoff?: ApprovalHandoff | undefined;
  compacting?: boolean;
  items: readonly T[];
  /** After the count: `waiting` on Home, `waiting here` in a session. */
  waitingLabel: string;
  testId: string;
  error?: string;
  offline?: boolean;
  snapshotError?: string;
  onRetry?: () => void;
  onStatusNotice?: (note: string) => void;
  onDecide: (
    item: T,
    decision: 'approve' | 'deny',
    feedback?: string,
    liveReviewId?: string,
  ) => void | Promise<string | undefined>;
  onDismiss: (item: T) => void;
  /** Stories only: the starting position and the starting state of the card there. */
  startAt?: number;
  startCard?: { startRejecting?: string; startError?: string; startExpanded?: boolean; startArtifactPath?: string };
}
