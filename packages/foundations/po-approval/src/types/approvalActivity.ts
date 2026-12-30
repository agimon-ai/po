import type { PoApprovalPrompt } from '@agimon-ai/po-core/web';

import type { ApprovalVoiceCard } from './voiceHint';

/** The session channel the Activity card reads. */
export const approvalActivityChannelType = 'approval_activity';
/** The session methods the card answers through. */
export const approvalMethodService = 'approval';

/** Structured refusal codes on approval method replies (mirrors po-core's `PoApprovalFailureCode`). */
export type ApprovalFailureCode =
  | 'stale_revision'
  | 'gone'
  | 'host_disconnected'
  | 'forbidden'
  | 'not_found'
  | 'too_large'
  | 'unavailable';

/** Opaque immutable pinned evidence reference for dormant-safe global preview. */
export interface ApprovalPinnedArtifactRef {
  readonly approvalId: string;
  readonly revision: number;
  readonly pinIndex: number;
  readonly sha256: string;
  readonly sizeBytes: number;
  readonly label: string;
  readonly path: string;
  /** `report` marks the optional HTML report; absent on legacy pins. */
  readonly role?: 'report' | 'evidence';
  /** `request` pins came with the request; `assistant` pins were attached later as evidence. */
  readonly origin?: 'request' | 'assistant';
  /** Copy inside the approval's artifact folder, when one was made. */
  readonly folderPath?: string;
}

/** One open request as the card shows it: the bounded description, never the call's arguments. */
export interface ApprovalCardWire extends PoApprovalPrompt {
  /** Server projection for this record and recipient. Absent on older hosts. */
  readonly eligibleAuthority?: 'owner' | 'interacting-member';
  readonly canInspectEvidence?: boolean;
  /** Approving goes through the route that checks the device, never through the live connection. */
  readonly verifyDevice?: true;
  /** The revision a decision must name, so a stale answer is refused. */
  readonly revision: number;
  /** Running calls and uncertain outcomes have no retry or decision controls. */
  readonly state: 'pending' | 'approved' | 'running' | 'interrupted';
  /** Why a call is waiting, or what is known about an interrupted call. */
  readonly reason?: string;
  /** Host-confirmed orphan; only these pending or approved requests may be dismissed. */
  readonly sessionGone?: true;
  /** The owning session's name, workspace folder, and stable workspace ID; for Home and filtering. */
  readonly sessionName?: string;
  readonly workspaceName?: string;
  readonly workspaceId?: string;
  /** Originating session ID for Home and global evidence previews. */
  readonly sessionId?: string;
  /** Number of immutable pinned evidence snapshots attached to this request. */
  readonly pinnedEvidenceCount?: number;
  /** Opaque immutable snapshot references for dormant-safe global evidence preview. */
  readonly pinnedArtifacts?: readonly ApprovalPinnedArtifactRef[];
  /** Display name of the computer this request came from, set only by multi-computer clients. */
  readonly hostLabel?: string;
}

export interface ApprovalActivityPayload {
  /** Channel identity only. Voice independently confirms whether this revision is armed. */
  readonly voiceCard?: ApprovalVoiceCard;
  readonly approvals: readonly ApprovalCardWire[];
}
