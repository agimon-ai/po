import type { PoApprovalService } from '@agimon-ai/po-core/approval';
import type { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import type { PoReviewService } from '@agimon-ai/po-core/review';
import type { ProfileRuntimeSnapshot } from '@agimon-ai/po-profile';
import type { Task, TaskBinding, taskProgress } from '@agimon-ai/po-task/taskService';
import type { Context } from 'effect';
export interface RoutineContext {
  readonly taskProgress: typeof taskProgress;
  readonly invocation: Context.Service.Shape<typeof PoInvocation>;
  applied(): ProfileRuntimeSnapshot | undefined;
  approval?(): PoApprovalService | undefined;
  reviewer(): PoReviewService | undefined;
  entries(): AsyncIterable<unknown>;
  now(): number;
}

export interface RoutineInspection {
  readonly applied: boolean;
  readonly routines: readonly NonNullable<NonNullable<ProfileRuntimeSnapshot['settings']>['routines']>[number][];
  readonly bindings: readonly TaskBinding[];
  readonly tasks: readonly Task[];
  readonly progress: readonly string[];
}

export interface RoutineInspectionService {
  inspect(): Promise<RoutineInspection>;
}
