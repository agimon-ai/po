import type {
  ReviewBindingV1,
  ReviewReceiptStatus,
  ReviewFreshnessResult,
  ReviewPreparation,
} from '@agimon-ai/po-core/review';

import type { LedgerOptions } from '../reviewFreshnessLedger/type';

export interface ReviewFreshnessServiceOptions extends LedgerOptions {
  readonly lookupReviewReceipt?: (binding: ReviewBindingV1) => Promise<ReviewReceiptStatus>;
  readonly now?: () => number;
  readonly leaseMs?: number;
}
export interface Reservation {
  input: ReviewPreparation;
  binding: ReviewBindingV1;
  lineageId: string;
  lineageMatch: ReviewFreshnessResult['lineageMatch'];
  generation: number;
  expiresAt: number;
}
