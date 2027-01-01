import type { PoPositionsService } from '@agimon-ai/po-core/hubChannel';

import type { Task, TaskCompletionEvent, TaskDocument } from '../../models/task';

export const RETENTION_MS = 90 * 86400000;

export function completionOrigin(
  workspaceId: string | undefined,
  sessionId: string,
  positions?: Pick<PoPositionsService, 'verifyCaller'>,
) {
  const origin = { workspaceId: workspaceId ?? '', sessionId };
  const check = positions?.verifyCaller({ sessionId, main: true });
  if (
    !check?.ok ||
    !workspaceId ||
    check.position.workspaceId !== workspaceId ||
    !check.position.tenureOpen ||
    check.position.holderSessionId !== sessionId
  )
    return origin;
  return { ...origin, positionId: check.position.id, tenureId: String(check.position.tenure) };
}

export function retainedEvents(document: Partial<TaskDocument>, now: number) {
  return Array.isArray(document.completionEvents)
    ? document.completionEvents.filter(
        (event) =>
          event &&
          typeof event.transitionId === 'string' &&
          event.transitionId &&
          Number.isSafeInteger(event.taskId) &&
          (event.kind === 'task_completed' || event.kind === 'task_reopened') &&
          typeof event.occurredAt === 'string' &&
          Date.parse(event.occurredAt) >= now - RETENTION_MS &&
          typeof event.workspaceId === 'string' &&
          typeof event.sessionId === 'string',
      )
    : [];
}

export function completionCoverage(document: TaskDocument): 'partial' | 'complete' {
  return document.completionCoverage === 'partial' ||
    (!document.completionEvents && (document.rev || document.tasks.length)) ||
    document.tasks.some((task) => task.status === 'completed' && (!task.completedAt || !task.completionTransitionId))
    ? 'partial'
    : 'complete';
}

/** Net against the entire retained history before selecting a calendar window or tenure. */
export function netCompletions(events: readonly TaskCompletionEvent[]) {
  const active = new Map<string, TaskCompletionEvent>();
  for (const event of events) {
    const key = event.taskId + ':' + event.transitionId;
    if (event.kind === 'task_completed') active.set(key, event);
    else active.delete(key);
  }
  return [...active.values()];
}

function checkObligations(task: Task, before: Task | undefined, verifiedDispatchKey?: string) {
  const previous = before?.outcomeObligations ?? [];
  const obligations = task.outcomeObligations ?? previous;
  if (!previous.length && !obligations.length) return;
  const keys = new Set(obligations.map((item) => item.dispatchKey));
  if (keys.size !== obligations.length || previous.some((item) => !keys.has(item.dispatchKey)))
    throw new Error('Cannot discard task obligations');
  let verified = false;
  for (const item of obligations) {
    if (item.state !== 'verified') continue;
    const prior = previous.find((old) => old.dispatchKey === item.dispatchKey);
    const preserved = prior?.state === 'verified' && prior.evidenceRef === item.evidenceRef;
    if (
      !item.evidenceRef?.trim() ||
      (!preserved &&
        (prior?.state !== 'review_ready' ||
          prior.deliveryState !== 'admitted' ||
          !verifiedDispatchKey ||
          verifiedDispatchKey !== item.dispatchKey))
    )
      throw new Error('Task verification requires reviewed evidence');
    verified = true;
  }
  if (
    task.status === 'completed' &&
    (!verified || obligations.some((item) => !['verified', 'cancelled', 'reassigned'].includes(item.state)))
  )
    throw new Error('Task obligations require verification before completion');
  task.outcomeObligations = obligations;
}

/** Runs under the same lock as the task commit, on both persistence hosts. */
export function recordCompletions(
  previous: TaskDocument,
  next: TaskDocument,
  origin: () => ReturnType<typeof completionOrigin>,
  verifiedDispatchKey?: string,
): TaskDocument {
  const now = Date.now();
  const occurredAt = new Date(now).toISOString();
  const events = retainedEvents(previous, now);
  const byId = new Map(previous.tasks.map((task) => [task.id, task]));
  let coverage = completionCoverage(previous);
  const seen = new Set<number>();
  const tasks = next.tasks.map((row) => {
    if (seen.has(row.id)) throw new Error('Duplicate task id in commit');
    seen.add(row.id);
    const before = byId.get(row.id);
    const { completedAt: _at, completionTransitionId: _id, ...fields } = row;
    const result: Task = fields;

    checkObligations(result, before, verifiedDispatchKey);
    // Credits append under this same lock. Never reattribute historical evidence to a new holder.
    if (result.credits?.length) {
      const previousCredits = new Map(
        before?.credits?.map((credit) => [JSON.stringify(credit.evidenceHashes), credit]),
      );
      result.credits = result.credits.map(
        (credit) => previousCredits.get(JSON.stringify(credit.evidenceHashes)) ?? { ...credit, origin: origin() },
      );
    }
    if (before?.status === 'completed' || before?.status === 'deleted') {
      if (result.status === 'deleted' || result.status === 'completed') {
        if (before.completedAt) result.completedAt = before.completedAt;
        if (before.completionTransitionId) result.completionTransitionId = before.completionTransitionId;
      } else if (before.status === 'completed') {
        const original = events.find(
          (event) =>
            event.taskId === row.id &&
            event.transitionId === before.completionTransitionId &&
            event.kind === 'task_completed',
        );
        if (original) events.push({ ...original, kind: 'task_reopened', occurredAt });
        if (result.outcomeObligations)
          result.outcomeObligations = result.outcomeObligations.map((item) => {
            if (item.state !== 'verified') return item;
            const { evidenceRef: _ref, ...review } = item;
            return { ...review, state: 'review_ready', updatedAt: occurredAt };
          });
      }
    } else if (row.status === 'completed' && row.timebox?.target === undefined) {
      const attribution = origin();
      if (!attribution.workspaceId || !attribution.sessionId) coverage = 'partial';
      result.completedAt = occurredAt;
      result.completionTransitionId = crypto.randomUUID();
      events.push({
        ...attribution,
        taskId: row.id,
        transitionId: result.completionTransitionId,
        kind: 'task_completed',
        occurredAt,
      });
    }
    return result;
  });
  return { ...next, tasks, completionEvents: events, completionCoverage: coverage };
}
