/**
 * Host-verified source authority checks and typed identity helpers for
 * `@agimon-ai/po-task` intelligence contributions.
 *
 * Ensures task documents are never emitted across sessions, partitions, or
 * lanes, and never relabels private tasks as organizational.
 */

import type {
  IntelligenceAudience,
  IntelligenceAuthorityContext,
  IntelligenceLane,
  IntelligenceReference,
  TypedCorrelationKey,
} from '@agimon-ai/po-core/intelligence';

import type { Task } from '../../models/task';

export const TASK_INTELLIGENCE_CONTRIBUTOR_ID = 'po-task';
export const TASK_INTELLIGENCE_NAMESPACE = 'po-task';

const MAX_SUBJECT_CHARS = 120;

/**
 * Host-verified binding describing the session, partition, and lane that own
 * the task document snapshot. Must be derived from verified session authority,
 * never inferred from caller arguments or task prose.
 */
export interface TaskIntelligenceSourceContext {
  readonly sessionId: string;
  readonly sessionGeneration?: string;
  readonly partitionKey: string;
  readonly lane: IntelligenceLane;
  readonly workspaceId?: string;
  readonly spaceId?: string;
  readonly parentSpaceId?: string;
  readonly seatId?: string;
}

export function throwIfAborted(signal: AbortSignal): void {
  if (!signal.aborted) return;
  const reason: unknown = signal.reason;
  if (reason instanceof Error) throw reason;
  const message = typeof reason === 'string' && reason.length > 0 ? reason : 'Task intelligence collection aborted.';
  const error = new Error(message);
  error.name = 'AbortError';
  throw error;
}

export function truncate(text: string, maxChars = MAX_SUBJECT_CHARS): string {
  const normalized = text.replace(/\s+/g, ' ').trim();
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, maxChars - 1)}…`;
}

export function parseNowMs(nowIso: string): number {
  const parsed = Date.parse(nowIso);
  return Number.isFinite(parsed) ? parsed : Date.now();
}

/** Deterministic, edge-portable FNV-1a 32-bit digest for cursor comparison. */
export function fnv1a(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

function isNonEmpty(value: string | undefined): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

/**
 * Verify that the task document's source session, generation, partition, lane,
 * and scope claims match the caller's verified authority context.
 *
 * Returns undefined (fail closed) on any mismatch or missing required binding.
 * Never relabels private tasks as organizational or widens scope to caller claims.
 */
export function resolveAuthorizedAudience(
  source: TaskIntelligenceSourceContext | undefined,
  caller: IntelligenceAuthorityContext,
): IntelligenceAudience | undefined {
  if (!source) return undefined;
  if (!isNonEmpty(source.sessionId) || !isNonEmpty(source.partitionKey)) return undefined;
  if (source.sessionId !== caller.sessionId) return undefined;
  if (source.sessionGeneration !== undefined && source.sessionGeneration !== caller.sessionGeneration) {
    return undefined;
  }
  if (source.partitionKey !== caller.partitionKey) return undefined;
  if (source.lane !== caller.lane) return undefined;

  if (source.lane === 'organizational') {
    if (!isNonEmpty(source.seatId) || source.seatId !== caller.seatId) return undefined;
    if (source.workspaceId !== undefined && source.workspaceId !== caller.workspaceId) return undefined;
    if (source.spaceId !== undefined && source.spaceId !== caller.spaceId) return undefined;
    return {
      scope: 'org-seat',
      partitionKey: source.partitionKey,
      ...(source.workspaceId ? { workspaceId: source.workspaceId } : {}),
      seatId: source.seatId,
    };
  }

  // Private lane: never emit as org-seat and never widen beyond the verified source scope.
  if (source.parentSpaceId !== undefined && source.parentSpaceId !== caller.parentSpaceId) return undefined;
  if (source.spaceId !== undefined && source.spaceId !== caller.spaceId) return undefined;
  if (source.workspaceId !== undefined && source.workspaceId !== caller.workspaceId) return undefined;

  if (isNonEmpty(source.parentSpaceId)) {
    return {
      scope: 'personal-in-space',
      partitionKey: source.partitionKey,
      ...(source.workspaceId ? { workspaceId: source.workspaceId } : {}),
    };
  }
  return {
    scope: 'personal',
    partitionKey: source.partitionKey,
    ...(source.workspaceId ? { workspaceId: source.workspaceId } : {}),
  };
}

export function readObjectiveId(task: Task): string | undefined {
  const raw = task.metadata?.['objectiveId'];
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function isDelegationActive(task: Task): boolean {
  const state = task.delegation?.state;
  return (state === 'requested' || state === 'running') && !task.delegation?.cancelRequested;
}

export function taskRevision(docRev: number, task: Task): string {
  const parts = [
    String(docRev),
    String(task.id),
    task.subject,
    task.status,
    task.updatedAt ?? '',
    (task.blockedBy ?? []).join(','),
    task.delegation?.state ?? '',
    task.delegation?.cancelRequested ? 'cancel' : '',
    task.delegation?.endedAt ?? '',
    task.runs ? `${task.runs.window}:${task.runs.count}` : '',
    task.binding?.definition ?? '',
    readObjectiveId(task) ?? '',
  ];
  return `t1:${fnv1a(parts.join('|'))}`;
}

export function taskRef(docRev: number, task: Task, windowId?: string): IntelligenceReference {
  return {
    namespace: TASK_INTELLIGENCE_NAMESPACE,
    resourceType: 'task',
    resourceId: String(task.id),
    revision: taskRevision(docRev, task),
    ...(windowId ? { windowId } : {}),
  };
}

export function delegationRef(task: Task): IntelligenceReference | undefined {
  const delegation = task.delegation;
  if (!delegation) return undefined;
  const revision = `d1:${delegation.state}:${delegation.cancelRequested ? '1' : '0'}:${delegation.endedAt ?? ''}`;
  return {
    namespace: TASK_INTELLIGENCE_NAMESPACE,
    resourceType: 'delegation',
    resourceId: delegation.requestId,
    revision,
  };
}

export function routineBindingRef(task: Task, windowId?: string): IntelligenceReference | undefined {
  if (!task.binding) return undefined;
  return {
    namespace: TASK_INTELLIGENCE_NAMESPACE,
    resourceType: 'routine-binding',
    resourceId: task.binding.key,
    revision: task.binding.definition,
    ...(windowId ? { windowId } : {}),
  };
}

export function objectiveLinkRef(docRev: number, task: Task, objectiveId: string): IntelligenceReference {
  return {
    namespace: TASK_INTELLIGENCE_NAMESPACE,
    resourceType: 'task-objective-link',
    resourceId: objectiveId,
    revision: taskRevision(docRev, task),
  };
}

export function taskCorrelations(task: Task): TypedCorrelationKey[] | undefined {
  const keys: TypedCorrelationKey[] = [];
  const objectiveId = readObjectiveId(task);
  if (objectiveId) {
    keys.push({
      namespace: TASK_INTELLIGENCE_NAMESPACE,
      kind: 'objective-id',
      value: objectiveId,
    });
  }
  if (task.binding) {
    keys.push({
      namespace: TASK_INTELLIGENCE_NAMESPACE,
      kind: 'routine-binding-key',
      value: task.binding.key,
    });
  }
  if (task.delegation) {
    keys.push({
      namespace: TASK_INTELLIGENCE_NAMESPACE,
      kind: 'delegation-request-id',
      value: task.delegation.requestId,
    });
  }
  return keys.length > 0 ? keys : undefined;
}
