import type { PoApprovalGrantDecisionStatus } from '@agimon-ai/po-core/approval';
import type { PoReviewService } from '@agimon-ai/po-core/review';

import type { GuardCheckpointStore } from '../guardCheckpoint/type';

export interface ReviewGuardServiceOptions {
  readonly sessionId: string;
  readonly review: PoReviewService;
  readonly checkpoints: GuardCheckpointStore;
  readonly now?: () => number;
  /** Optional lookup of derived grant decision status from host approval root. */
  readonly grantDecisionStatus?: (
    sessionId: string,
    approvalId: string,
  ) => Promise<PoApprovalGrantDecisionStatus | undefined>;
  /** Optional telemetry hook for structured, content-free guardrail events. */
  readonly onTelemetry?: (event: string, fields: Readonly<Record<string, unknown>>) => void;
}
