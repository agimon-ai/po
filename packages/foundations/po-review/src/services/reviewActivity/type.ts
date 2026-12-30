import type {
  PoReviewActivityService,
  ReviewEscalateAfter,
  ReviewerAction,
  ReviewerRegistration,
  ReviewView,
} from '@agimon-ai/po-core/review';

import type { ReviewRoundsLedger } from '../reviewRounds/type';

export interface ReviewActivityOptions {
  readonly sessionId: string;
  /** Built by the caller with `escalateAfter` reading this registry, see {@link ReviewActivity.escalateAfter}. */
  readonly ledger: () => ReviewRoundsLedger;
  /** Effective enabled flag from Reviews settings; false shows the reviewer as off. */
  readonly isEnabled?: (reviewerId: string) => boolean | undefined;
  readonly publish?: (view: ReviewView) => void;
  readonly debounceMs?: number;
  readonly maxEscalations?: number;
  readonly now?: () => number;
  readonly onError?: (error: unknown) => void;
}

export interface ReviewActivity extends PoReviewActivityService {
  escalateAfter(reviewerId: string): ReviewEscalateAfter;
  reviewer(reviewerId: string): ReviewerRegistration | undefined;
  /** Forward reviewer-specific work (fix-suggestions, change-rule) to the reviewer. */
  act(reviewerId: string, action: ReviewerAction, signal?: AbortSignal): Promise<boolean>;
  /** Schedule a debounced republish. */
  changed(): void;
  /** Listen to every published view (escalation notices and asks). */
  onView(listener: (view: ReviewView) => void): () => void;
  dispose(): void;
}
