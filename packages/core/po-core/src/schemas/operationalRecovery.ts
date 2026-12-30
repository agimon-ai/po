import type { PoOperationalAuthorityPartition, PoOperationalGraphIdentity } from './operationalGraph';
import { defineServiceContract } from './serverScope';

/** Optimistic fence for a single operational blocker, never a numeric task prerequisite. */
export interface PoRecoveryRevision {
  readonly authorityPartition: PoOperationalAuthorityPartition;
  readonly blockerId: string;
  readonly expectedRevision: number;
}

/** Persist before dispatch. Recheck revision, generation and live lease before committing an outcome. */
export interface PoRecoveryClaim extends PoRecoveryRevision {
  readonly claimGeneration: number;
  /** Business attempts only; delivery retries reuse the request key. */
  readonly attemptNo: number;
  readonly requestKey: string;
  readonly leaseToken: string;
  readonly leaseDeadline: number;
}

/** Audit data only: no live lease token, execution instructions or approval grants. */
export interface PoRecoveryAttemptReceipt extends Omit<PoRecoveryClaim, 'leaseToken' | 'leaseDeadline'> {
  readonly completedAt: number;
  readonly evidenceRefs: readonly string[];
  /** An uncertain external effect stops automatic replay. */
  readonly outcome: 'resolved' | 'retry' | 'escalated' | 'ineligible' | 'uncertain';
}

/** Check before revival and again at admission. Missing authority or prerequisite data fails closed. */
export interface PoRecoveryEligibilityCheck extends PoRecoveryRevision {
  readonly workspaceId: string;
  readonly sessionId: string;
  readonly runtimeGeneration: number;
  readonly seat?: { readonly positionId: string; readonly tenureId: string };
  readonly workItem: PoOperationalGraphIdentity;
  readonly phase: 'revival' | 'admission';
}

/** Eligibility is not authorization. Keep ineligible delivery intents pending. */
export type PoRecoveryEligibility =
  | { readonly eligible: true }
  | {
      readonly eligible: false;
      readonly reason:
        | 'unavailable'
        | 'stale'
        | 'untrusted'
        | 'participationDisabled'
        | 'profileNotReady'
        | 'inactiveSession'
        | 'authorityChanged'
        | 'holderChanged'
        | 'reportingSuspended'
        | 'operationalBlocker'
        | 'taskPrerequisite'
        | 'uncertain';
    };

export interface PoTaskRecoveryService {
  /** Verify a nondeleted task in its owner's store independently of readiness. */
  exists(task: Extract<PoOperationalGraphIdentity, { kind: 'task' }>): Promise<boolean>;
  /** Only the task owner can confirm current numeric prerequisites. Missing evidence fails closed. */
  prerequisitesMet(task: Extract<PoOperationalGraphIdentity, { kind: 'task' }>): Promise<boolean>;
}

export const PO_TASK_RECOVERY_CONTRACT = defineServiceContract<PoTaskRecoveryService>()('po/task-recovery', {
  scope: 'host',
  description: 'Recheck numeric task prerequisites before recovery revival or admission.',
});
