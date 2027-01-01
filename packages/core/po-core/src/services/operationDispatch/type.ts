import type { PoApprovalService } from '../../schemas/approval';
import type { PoLintReviewService } from '../../schemas/lintReview';
import type {
  PoOperationAfterEvent,
  PoOperationAfterResult,
  PoOperationBeforeEvent,
  PoOperationBeforeResult,
  PoOperationCall,
} from '../../schemas/operationHook';
import type { PoReviewService } from '../../schemas/review';
import type { GrantLedger } from '../grantLedger/type';

export type OperationHookEntry =
  | {
      readonly owner: string;
      readonly event: 'operation_before';
      /** `'block'`: a throwing hook blocks the call with `hook/blocked` instead of failing open. */
      readonly failure?: 'block';
      handle(event: PoOperationBeforeEvent): PoOperationBeforeResult | void | Promise<PoOperationBeforeResult | void>;
    }
  | {
      readonly owner: string;
      readonly event: 'operation_after';
      readonly failure?: 'block';
      handle(event: PoOperationAfterEvent): PoOperationAfterResult | void | Promise<PoOperationAfterResult | void>;
    };

export interface OperationDispatchInput<T> {
  readonly call: PoOperationCall;
  /** Host-owned, never exposed to hooks. */
  readonly scopedWaitFence?: (args: readonly unknown[]) => boolean;
  readonly perform: (args: readonly unknown[]) => Promise<T>;
  readonly signal?: AbortSignal;
  readonly sessionId: string;
  readonly hooks: readonly OperationHookEntry[];
  readonly ledger: GrantLedger;
  readonly review?: PoReviewService;
  readonly lint?: PoLintReviewService;
  readonly approval?: PoApprovalService;
  /** A throwing hook is reported here and skipped: hooks fail open, reviews decide their own `unavailable`. */
  readonly onError: (error: unknown) => void;
}
