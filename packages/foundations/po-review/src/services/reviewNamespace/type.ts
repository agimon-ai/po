import type { PoReviewService, ReviewPhase } from '@agimon-ai/po-core/review';

export interface ReviewNamespaceOptions {
  readonly sessionId: string;
  readonly review: PoReviewService;
}

export interface ReviewRulesQuery {
  readonly subject: string;
  readonly phase?: ReviewPhase;
  readonly facts?: Readonly<Record<string, string>>;
}
