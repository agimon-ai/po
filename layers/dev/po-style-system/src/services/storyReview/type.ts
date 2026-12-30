import type {
  PoReviewActivityService,
  PoReviewService,
  ReviewFinding,
  ReviewModelAttempt,
  StoryReviewEvaluation,
} from '@agimon-ai/po-core/review';

import type { RenderProvenance } from '../../types/renderProvenance';
import type { StoryReviewContext } from '../storyReviewContext/type';
import type { QueueOptions } from '../storyReviewQueue/type';
import type { createStoryReviewRubric } from '../storyReviewRubric';
import type { createStoryReviewState } from '../storyReviewState';
import type { StoredReview } from '../storyReviewState/type';

export interface StoryReview extends StoredReview {
  revision: number;
  capturedAt: number;
  componentRevision?: string;
  digest?: string;
  evidenceDigest?: string;
  force?: boolean;
  models?: readonly string[];
  rubricVersion?: string;
  effectiveRuleDigests?: Record<string, string>;
  attempts: ReviewModelAttempt[];
  findings: (ReviewFinding & { findingId: string })[];
  evaluations: readonly StoryReviewEvaluation[];
  humanApproval: 'not-granted';
  dispositions: Record<string, unknown>[];
  delivered?: boolean;
  automatic?: boolean;
  reason?: string;
}
export interface StoryPolicy {
  status: 'disabled' | 'needs-confirmation' | 'ready' | 'unavailable';
  automatic: boolean;
  models: readonly string[];
}
export interface StoryRuntimeOptions extends QueueOptions {
  root: string;
  measure?: (
    metric:
      | 'artifact_count'
      | 'dedupe_hit_count'
      | 'logical_review_count'
      | 'provider_attempt_count'
      | 'duplicate_billable_calls_per_digest'
      | 'auto_followup_count',
  ) => void;
  state: ReturnType<typeof createStoryReviewState<StoryReview>>;
  rubric: ReturnType<typeof createStoryReviewRubric>;
  policy(): Promise<StoryPolicy>;
  context(p: RenderProvenance): Promise<StoryReviewContext | undefined>;
  readFrame(path: string): Promise<Uint8Array>;
  reviewer(): PoReviewService | undefined;
  activity(): PoReviewActivityService | undefined;
  admit(text: string, requestId: string): Promise<void>;
}
