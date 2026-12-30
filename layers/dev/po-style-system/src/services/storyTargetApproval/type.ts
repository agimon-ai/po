import type { PoApprovalService } from '@agimon-ai/po-core/approval';
import type { FileSystem } from '@agimon-ai/po-core/platform';

import type { RenderProvenance } from '../../types/renderProvenance';
import type { StoredReview } from '../storyReviewState/type';
import type { StyleSystemPath } from '../stylePath';
export interface TargetRequest {
  requestRevisionId: string;
  conflictKey: string;
  artifactId: string;
  reportPath?: string;
  provenance: RenderProvenance;
  reportDigest: string;
  submissionNonce: string;
}
export interface TargetRevision extends TargetRequest {
  state:
    | 'none'
    | 'pending'
    | 'approved-applying'
    | 'approved'
    | 'denied'
    | 'cancelled'
    | 'failed'
    | 'interrupted-unverified'
    | 'stale';
  approvalId?: string;
  decidedBy?: string;
  decidedAt?: number;
  contentDigest?: string;
  revisionDir?: string;
  inspection?: {
    revisionDirExists: boolean;
    manifestFound: boolean;
    manifestReadable: boolean;
    priorVerifiedBaselineUntouched: true;
  };
}
export interface TargetApprovalOptions {
  fs: FileSystem;
  path: StyleSystemPath;
  resolveApproval(this: void): PoApprovalService | undefined;
  checkoutRoot: string;
  state: {
    list(): Promise<StoredReview[]>;
    targets(): Promise<TargetRevision[]>;
    saveTarget(revision: TargetRevision): Promise<void>;
  };
  current(this: void, provenance: RenderProvenance): Promise<boolean>;
  readFrame(this: void, path: string): Promise<Uint8Array>;
}
