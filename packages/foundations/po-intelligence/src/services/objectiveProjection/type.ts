import type { ObjectiveReceipt, ObjectiveStatus } from '../objectives/type';

export interface ObjectiveWindowRef {
  readonly id: string;
  readonly start: number;
  readonly end: number;
}

/** Explicit task-to-objective association keyed strictly by objectiveId. */
export interface TaskObjectiveLink {
  readonly taskId: string;
  readonly objectiveId: string;
  readonly revision?: string;
  readonly state?: string;
}

export interface ObjectiveProjectionInput {
  readonly now: number;
  readonly status?: ObjectiveStatus;
  readonly taskLinks?: readonly TaskObjectiveLink[];
  readonly waitingObjectiveWindows?: readonly ObjectiveWindowRef[];
  readonly handledObjectiveKeys?: readonly string[];
  /** Threshold in ms before window end to classify an open objective as closing-soon. Defaults to 24h. */
  readonly closingSoonMs?: number;
}

export type ProjectedObjectiveState = 'met' | 'open' | 'closing-soon' | 'missed';
export type ReceiptFreshness = 'current' | 'late' | 'none';
export type ObjectiveSuppressionReason = 'already-completed' | 'waiting-on-dependency' | 'recently-addressed';

export interface ProjectedTaskLink {
  readonly identityKind: 'task-objective-link';
  readonly taskId: string;
  readonly objectiveId: string;
  readonly revision?: string;
  readonly state?: string;
}

export interface ProjectedObjectiveReceipt {
  readonly receiptId: string;
  readonly recordedAt: number;
  readonly late: boolean;
  readonly runId: string;
  readonly evidenceRef: string;
}

export interface ProjectedObjective {
  readonly identityKind: 'profile-objective';
  readonly objectiveId: string;
  readonly definitionToken: string;
  readonly windowId: string;
  readonly measure: string;
  readonly unit: string;
  readonly window: {
    readonly start: number;
    readonly end: number;
    readonly startAt: string;
    readonly endAt: string;
  };
  readonly actual: number;
  readonly target: number;
  readonly remaining: number;
  readonly met: boolean;
  readonly gap: string;
  readonly state: ProjectedObjectiveState;
  readonly receiptFreshness: ReceiptFreshness;
  readonly lastReceipt?: ProjectedObjectiveReceipt;
  readonly explicitTaskLinks: readonly ProjectedTaskLink[];
  readonly waitingObjectiveWindow: boolean;
  readonly alreadyHandled: boolean;
  readonly suppressionReason?: ObjectiveSuppressionReason;
}

export interface ObjectiveProjection {
  readonly projectedAt: string;
  readonly selectionKey?: string;
  readonly profileName?: string;
  readonly objectives: readonly ProjectedObjective[];
}

export type { ObjectiveReceipt, ObjectiveStatus };
