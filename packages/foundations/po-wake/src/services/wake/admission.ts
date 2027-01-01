import type { PoHubSessionExecutionState, PoScopedWaitAdmission } from '@agimon-ai/po-core/hubChannel';

type WakePlacement =
  | { kind: 'normal' }
  | { kind: 'scoped'; scope: PoScopedWaitAdmission }
  | { kind: 'defer'; reason: 'session_busy' | 'host_unattested' | 'unscoped_wait' | 'stale_attestation' };

/** This is a preflight only. Placement and execution still require the host's independent fence. */
export function wakePlacement(state: PoHubSessionExecutionState | undefined, now: number): WakePlacement {
  if (state?.isIdle !== true || state.hasPendingMessages !== false) return { kind: 'defer', reason: 'session_busy' };
  const count = state.pendingApprovalCount;
  if (typeof state.awaitingInput !== 'boolean' || count === undefined || !Number.isSafeInteger(count) || count < 0)
    return { kind: 'defer', reason: 'unscoped_wait' };
  if (!state.awaitingInput && count === 0) return { kind: 'normal' };
  const scope = state.scopedWaitAdmission;
  if (scope?.supported !== true || scope.isolatedFromPendingApprovals !== true)
    return { kind: 'defer', reason: 'host_unattested' };
  const age = now - scope.attestedAt;
  if (
    !Number.isSafeInteger(scope.attestedAt) ||
    !Number.isSafeInteger(scope.maxStaleMs) ||
    scope.maxStaleMs <= 0 ||
    age < 0 ||
    age >= scope.maxStaleMs
  )
    return { kind: 'defer', reason: 'stale_attestation' };
  const ids = (values: readonly string[]) =>
    Array.isArray(values) &&
    values.every((id) => typeof id === 'string' && id.trim()) &&
    new Set(values).size === values.length;
  if (
    typeof scope.attestationRevision !== 'string' ||
    !scope.attestationRevision.trim() ||
    !ids(scope.frozenPendingApprovalIds) ||
    scope.frozenPendingApprovalIds.length !== count ||
    !ids(scope.frozenPendingFeedbackIds) ||
    state.awaitingInput !== scope.frozenPendingFeedbackIds.length > 0 ||
    !ids(scope.blockedTaskIds) ||
    !scope.blockedTaskIds.length ||
    !ids(scope.eligibleUnblockedTaskIds) ||
    !scope.eligibleUnblockedTaskIds.length ||
    scope.eligibleUnblockedTaskIds.some((id) => scope.blockedTaskIds.includes(id))
  )
    return { kind: 'defer', reason: 'unscoped_wait' };
  return { kind: 'scoped', scope };
}
