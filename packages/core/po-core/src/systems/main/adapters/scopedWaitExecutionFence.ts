import type { PoScopedWaitAdmission } from '../../../exports/hubChannel';
import type { PoOperationCall } from '../../../schemas/operationHook';

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Only explicit targets in the host's eligible set. No bulk clear, creation, reconciliation or graph rewrites. */
function scopedTaskAllowed(scope: PoScopedWaitAdmission, action: unknown, target: unknown): boolean {
  const eligible = (id: unknown) => {
    const key = String(id);
    return (
      (typeof id === 'number' || typeof id === 'string') &&
      Number.isSafeInteger(Number(id)) &&
      String(Number(id)) === key &&
      scope.eligibleUnblockedTaskIds.includes(key) &&
      !scope.blockedTaskIds.includes(key)
    );
  };
  switch (action) {
    case 'snapshot':
    case 'get':
    case 'active':
    case 'search':
    case 'list':
    case 'reviewStanding':
      return true;
    case 'delete':
    case 'cancel':
      return eligible(target);
    case 'recordReview':
    case 'verify':
    case 'reassign':
    case 'cancelObligation':
      return record(target) && eligible(target.taskId);
    case 'assign':
    case 'upsert': {
      const entries = Array.isArray(target) ? target : [target];
      return (
        entries.length > 0 && entries.every((entry) => record(entry) && eligible(entry.id) && !('blockedBy' in entry))
      );
    }
    default:
      return false;
  }
}

function scopedOperationAllowed(
  scope: PoScopedWaitAdmission,
  call: PoOperationCall,
  args: readonly unknown[],
  source?: string,
): boolean {
  const { kind, name } = call.operation;
  if (call.approvedCall || call.background || scope.frozenOperations?.some((op) => op.name === name)) return false;
  const [input] = args;
  if (kind === 'tool' && name === 'task') {
    if (args.length !== 1 || !record(input) || 'reconcile' in input) return false;
    return scopedTaskAllowed(
      scope,
      input.action,
      input.action === 'upsert' ? input.tasks : input.action === 'assign' ? input.assignments : input.id,
    );
  }
  if (kind === 'codemode' && name.startsWith('tasks.')) {
    const action = name.slice('tasks.'.length);
    if (action === 'upsert') {
      if (args.length !== 1) return false;
      if (record(input) && 'items' in input)
        return !('reconcile' in input) && scopedTaskAllowed(scope, action, input.items);
    }
    return scopedTaskAllowed(scope, action, input);
  }
  // Only foreground sandbox calls: each member is separately dispatched under the same binding.
  if (kind === 'tool' && name === 'exec')
    return source === '@agimon-ai/po-codemode' && record(input) && !input.background;
  return call.effect === 'read';
}

export class ScopedWaitExecutionFence {
  private active?: (call: PoOperationCall, args: readonly unknown[], source?: string) => boolean;

  capture(call: PoOperationCall, source?: string) {
    const fence = this.active;
    return fence && ((args: readonly unknown[]) => fence(call, args, source));
  }

  readonly bind = (scope: PoScopedWaitAdmission, isCurrent: () => boolean): (() => void) => {
    if (
      this.active ||
      !scope.supported ||
      !scope.isolatedFromPendingApprovals ||
      scope.frozenPendingApprovalIds.length !== (scope.frozenOperations?.length ?? 0)
    )
      throw new Error('Scoped wait unavailable.');
    const fence = (call: PoOperationCall, args: readonly unknown[], source?: string): boolean => {
      try {
        return isCurrent() === true && this.active === fence && scopedOperationAllowed(scope, call, args, source);
      } catch {
        return false;
      }
    };
    this.active = fence;
    return () => {
      if (this.active === fence) this.active = undefined;
    };
  };
}
