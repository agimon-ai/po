import type { FileSystem } from '@agimon-ai/po-core/platform';
import type {
  ReviewAcceptedFinding,
  ReviewEscalateAfter,
  ReviewEscalation,
  ReviewOpenEscalation,
  ReviewRoundTicket,
} from '@agimon-ai/po-core/review';
import type { Path } from 'effect';

export interface ReviewRoundsOptions {
  readonly fs: FileSystem;
  readonly path: Pick<Path.Path, 'dirname'>;
  readonly baseDirectory: string;
  readonly sessionId: string;
  /** Registered rounds-before-asking for a reviewer; unknown reviewers use 'never'. */
  readonly escalateAfter: (reviewerId: string) => ReviewEscalateAfter;
  /** Automatic follow-ups across all reviewers per person turn. */
  readonly runawayCap?: number;
  /** Legacy follow-up budget file read once when no ledger exists yet (limit 3 format). */
  readonly legacyBudgetPath?: string;
  readonly now?: () => number;
  readonly onCorrupt?: (path: string, keptAs: string | undefined, error: unknown) => void;
  readonly onChange?: () => void;
}

export interface StoredFinding {
  /** Delivered rounds this finding survived. */
  rounds: number;
  firstAt: number;
  lastAt: number;
}

export interface PendingRound {
  reviewerId: string;
  fingerprints: string[];
  at: number;
}

export type StoredEscalation = {
  -readonly [K in keyof ReviewEscalation]: ReviewEscalation[K];
} & { notified?: boolean };

export interface RoundsState {
  version: 1;
  findings: Record<string, Record<string, StoredFinding>>;
  handled: Record<string, number>;
  pending: Record<string, PendingRound>;
  escalations: StoredEscalation[];
  accepted: ReviewAcceptedFinding[];
  /** Automatic follow-ups delivered since the last plain person message. */
  automatic: number;
  resumedAt?: number;
}

export interface ReviewRoundsLedger {
  beginRound(reviewerId: string, fingerprints: readonly string[]): Promise<ReviewRoundTicket>;
  delivered(roundId: string): Promise<void>;
  released(roundId: string): Promise<void>;
  openEscalation(reviewerId: string, escalation: ReviewOpenEscalation): Promise<string>;
  resolve(reviewerId: string, fingerprints?: readonly string[]): Promise<void>;
  /** A plain person message: clears the runaway cap and any runaway item, never repeat escalations. */
  resetOnPersonMessage(): Promise<void>;
  /** Mark guidance status on an escalation; admitted clears it and records resumedAt. */
  setGuidance(
    escalationId: string,
    status: 'queued' | 'admitted' | 'failed',
    error?: string,
  ): Promise<StoredEscalation | undefined>;
  accept(findings: readonly Omit<ReviewAcceptedFinding, 'acceptedAt'>[]): Promise<void>;
  undoAccept(reviewerId: string, fingerprints: readonly string[]): Promise<void>;
  /** Close one escalation: guidance and change-rule reset its findings' rounds; continue clears the runaway cap. */
  close(escalationId: string, reason: 'guidance' | 'change-rule' | 'continue'): Promise<StoredEscalation | undefined>;
  markNotified(escalationIds: readonly string[]): Promise<void>;
  read(): Promise<RoundsState>;
  /** Reserve one automatic follow-up without findings (legacy budget callers). Undefined when capped. */
  reserve(producer: string): Promise<string | undefined>;
  readonly cap: number;
}
