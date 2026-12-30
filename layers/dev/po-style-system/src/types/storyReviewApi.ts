import type { StoryReview } from '../services/storyReview/type';
import type { PersonDisposition, RequestRecord, StoryRequest } from '../services/storyReviewRequests/type';
import type { TargetRevision } from '../services/storyTargetApproval/type';

export type StoryReviewDetail = Pick<
  StoryReview,
  | 'reviewId'
  | 'artifactId'
  | 'status'
  | 'revision'
  | 'capturedAt'
  | 'findings'
  | 'evaluations'
  | 'dispositions'
  | 'humanApproval'
  | 'reason'
> &
  Pick<TargetRevision, 'approvalId' | 'contentDigest' | 'inspection'> & {
    provenance: Omit<StoryReview['provenance'], 'checkoutRoot'>;
    findingCounts: { error: number; warn: number; human: number };
    targetApprovalStatus: TargetRevision['state'];
    stale: boolean;
  };
export type { PersonDisposition, StoryRequest };
export type StoryReviewPage = { sessionId: string; items: StoryReviewDetail[] };
export type StoryReviewReceipt = { revision: number; request: RequestRecord };
