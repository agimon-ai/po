import type {
  ObjectiveProjection,
  ObjectiveProjectionInput,
  ObjectiveSuppressionReason,
  ObjectiveWindowRef,
  ProjectedObjective,
  ProjectedObjectiveReceipt,
  ProjectedObjectiveState,
  ProjectedTaskLink,
  ReceiptFreshness,
  TaskObjectiveLink,
} from './type';

export type {
  ObjectiveProjection,
  ObjectiveProjectionInput,
  ObjectiveSuppressionReason,
  ObjectiveWindowRef,
  ProjectedObjective,
  ProjectedObjectiveReceipt,
  ProjectedObjectiveState,
  ProjectedTaskLink,
  ReceiptFreshness,
  TaskObjectiveLink,
} from './type';

const DEFAULT_CLOSING_SOON_MS = 86_400_000;

export function sameObjectiveWindow(a: ObjectiveWindowRef, b: ObjectiveWindowRef): boolean {
  return a.id === b.id && a.start === b.start && a.end === b.end;
}

function toIsoInstant(value: number, fallbackMs: number): string {
  const candidate = Number.isFinite(value) && value >= 0 ? value : fallbackMs;
  const date = new Date(candidate);
  return Number.isNaN(date.getTime()) ? new Date(fallbackMs).toISOString() : date.toISOString();
}

function classifyObjectiveState(
  met: boolean,
  now: number,
  end: number,
  closingSoonMs: number,
): ProjectedObjectiveState {
  if (met) return 'met';
  if (Number.isFinite(end) && now >= end) return 'missed';
  if (Number.isFinite(end) && end - now <= closingSoonMs) return 'closing-soon';
  return 'open';
}

function classifyReceiptFreshness(
  objectiveId: string,
  definitionToken: string,
  windowId: string,
  receipt: ObjectiveProjectionInput['status'] extends infer S
    ? S extends { receipt?: infer R }
      ? R
      : undefined
    : undefined,
): { freshness: ReceiptFreshness; lastReceipt?: ProjectedObjectiveReceipt } {
  if (!receipt) return { freshness: 'none' };
  if (
    receipt.objectiveId !== objectiveId ||
    receipt.definitionToken !== definitionToken ||
    receipt.window !== windowId
  ) {
    return { freshness: 'none' };
  }
  return {
    freshness: receipt.late ? 'late' : 'current',
    lastReceipt: Object.freeze({
      receiptId: receipt.receiptId,
      recordedAt: receipt.recordedAt,
      late: receipt.late,
      runId: receipt.runId,
      evidenceRef: receipt.evidenceRef,
    }),
  };
}

function findExactTaskLinks(
  objectiveId: string,
  links: readonly TaskObjectiveLink[] | undefined,
): readonly ProjectedTaskLink[] {
  if (!links || links.length === 0) return Object.freeze([]);
  const matched: ProjectedTaskLink[] = [];
  for (const link of links) {
    // Strict objective identity rule: only exact objectiveId equality binds a task link.
    // Never merge by title, measure, or fuzzy similarity.
    if (link.objectiveId !== objectiveId) continue;
    matched.push(
      Object.freeze({
        identityKind: 'task-objective-link' as const,
        taskId: link.taskId,
        objectiveId: link.objectiveId,
        ...(link.revision !== undefined ? { revision: link.revision } : {}),
        ...(link.state !== undefined ? { state: link.state } : {}),
      }),
    );
  }
  return Object.freeze(matched);
}

/**
 * Pure read-only projection over ProfileObjective status, explicit task-to-objective links,
 * and waitingObjectiveWindow / already-handled suppressions.
 */
export function projectObjectives(input: ObjectiveProjectionInput): ObjectiveProjection {
  const { now, status, taskLinks, waitingObjectiveWindows, handledObjectiveKeys } = input;
  const closingSoonMs =
    input.closingSoonMs !== undefined && input.closingSoonMs > 0 ? input.closingSoonMs : DEFAULT_CLOSING_SOON_MS;
  const handledSet = new Set(handledObjectiveKeys ?? []);

  const objectives: ProjectedObjective[] = (status?.objectives ?? []).map((obj) => {
    const windowRef: ObjectiveWindowRef = { id: obj.id, start: obj.start, end: obj.end };
    const remaining = Math.max(0, obj.target - obj.actual);
    const state = classifyObjectiveState(obj.met, now, obj.end, closingSoonMs);
    const { freshness, lastReceipt } = classifyReceiptFreshness(
      obj.id,
      obj.definitionToken,
      obj.windowId,
      status?.receipt,
    );
    const explicitTaskLinks = findExactTaskLinks(obj.id, taskLinks);
    const waitingObjectiveWindow = (waitingObjectiveWindows ?? []).some((w) => sameObjectiveWindow(w, windowRef));
    const alreadyHandled =
      handledSet.has(obj.definitionToken) ||
      handledSet.has(obj.windowId) ||
      handledSet.has(`${obj.id}:${obj.windowId}`);

    let suppressionReason: ObjectiveSuppressionReason | undefined;
    if (obj.met) suppressionReason = 'already-completed';
    else if (waitingObjectiveWindow) suppressionReason = 'waiting-on-dependency';
    else if (alreadyHandled) suppressionReason = 'recently-addressed';

    return Object.freeze({
      identityKind: 'profile-objective' as const,
      objectiveId: obj.id,
      definitionToken: obj.definitionToken,
      windowId: obj.windowId,
      measure: obj.measure,
      unit: obj.unit,
      window: Object.freeze({
        start: obj.start,
        end: obj.end,
        startAt: toIsoInstant(obj.start, now),
        endAt: toIsoInstant(obj.end, now),
      }),
      actual: obj.actual,
      target: obj.target,
      remaining,
      met: obj.met,
      gap: obj.gap,
      state,
      receiptFreshness: freshness,
      ...(lastReceipt ? { lastReceipt } : {}),
      explicitTaskLinks,
      waitingObjectiveWindow,
      alreadyHandled,
      ...(suppressionReason ? { suppressionReason } : {}),
    });
  });

  return Object.freeze({
    projectedAt: toIsoInstant(now, Date.now()),
    ...(status?.selectionKey !== undefined ? { selectionKey: status.selectionKey } : {}),
    ...(status?.profileName !== undefined ? { profileName: status.profileName } : {}),
    objectives: Object.freeze(objectives),
  });
}
