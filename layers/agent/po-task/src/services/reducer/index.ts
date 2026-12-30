import type { TaskErrorCode } from '../../dataTypes/taskErrors';
import {
  DELETED_STATUS,
  type DepToken,
  isDelegationActive,
  standingReviewToken,
  standingSignature,
  type Task,
  type TaskAction,
  type TaskDocument,
  type TaskItemMutation,
  type TaskMutationParams,
  type TaskStatus,
  type UpsertItemOutcome,
} from '../../models/task';
import { hasDependencyCycle } from '../../models/taskGraph';
import {
  isStanding,
  MAX_RUN_DETAIL_LENGTH,
  recordTimeboxRun,
  safeZone,
  type Timebox,
  timeboxError,
  toTimebox,
} from '../../models/timebox';
import { isTransitionValid } from '../invariants';
import type { CompletionCheck } from '../taskService/completion';

/** Default board capacity when a caller does not provide a configured limit. */

/** Bounds the work one call can do, and with it the size of one committed write. */
export const MAX_UPSERT_ITEMS = 100;

/**
 * A ref must start with a letter, which makes it structurally unconfusable with
 * a stringified id. That is why resolving a dependency token is just a `typeof`
 * check with no coercion heuristics.
 */
export const REF_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,31}$/;

/**
 * Reducer outcome. Closed tagged union: adding an action requires extending
 * this union and the response formatter, which the compiler enforces.
 *
 * `upsert` carries one outcome per request item. It is returned even when every
 * item failed (`error` is reserved for whole-call faults), so the tool layer
 * still has the per-item messages to report.
 */
export type Op =
  | { kind: 'upsert'; items: UpsertItemOutcome[]; applied: number; failed: number; reconciled?: boolean }
  | { kind: 'delete'; id: number; subject: string }
  | { kind: 'list'; statusFilter?: TaskStatus; includeDeleted: boolean }
  | { kind: 'get'; task: Task }
  | { kind: 'clear'; count: number; kept?: number }
  | { kind: 'error'; code: TaskErrorCode; message: string };

export interface ApplyResult {
  document: TaskDocument;
  op: Op;
}

/** Actions the reducer owns. `assign`/`cancel` are handled by the delegation manager. */
export type ReducerAction = Exclude<TaskAction, 'assign' | 'cancel' | 'reviewStanding' | 'active' | 'search'>;

/**
 * Does this op represent state that must reach disk?
 *
 * The exhaustive switch is the point: a future `Op` variant cannot be added
 * without declaring its persistence intent, so nothing silently starts or stops
 * bumping `rev`.
 */
export function isCommittingOp(op: Op): boolean {
  switch (op.kind) {
    case 'error':
    case 'list':
    case 'get':
      return false;
    case 'upsert':
      return op.reconciled === true || op.items.some((item) => item.kind === 'created' || item.kind === 'updated');
    case 'delete':
    case 'clear':
      return true;
  }
}

/** Joined per-item failures, for the thrown error when an upsert applied nothing. */
export function formatUpsertFailure(op: Extract<Op, { kind: 'upsert' }>): string {
  return op.items
    .filter((item) => item.kind === 'failed')
    .map((item) => `item[${item.index}]: ${item.message}`)
    .join('\n');
}

/** The single item's outcome, for callers that only ever send a batch of one. */
export function singleItemOutcome(op: Op): UpsertItemOutcome | undefined {
  return op.kind === 'upsert' ? op.items[0] : undefined;
}

function errorResult(document: TaskDocument, message: string, code: TaskErrorCode = 'invalid_input'): ApplyResult {
  return { document, op: { kind: 'error', code, message } };
}

function sameNumberList(a: number[] | undefined, b: number[] | undefined): boolean {
  const x = a ?? [];
  const y = b ?? [];
  return x.length === y.length && x.every((value, index) => value === y[index]);
}

function sameRecord(a: Record<string, unknown> | undefined, b: Record<string, unknown> | undefined): boolean {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

/**
 * Did this update change anything? A no-effect update (status re-set to its
 * current value, fields re-sent unchanged) reports "No change" rather than
 * "Updated #N": without the distinction a model can loop re-issuing the same
 * call believing it never landed.
 */
function taskChanged(before: Task, after: Task): boolean {
  return (
    before.subject !== after.subject ||
    before.status !== after.status ||
    before.description !== after.description ||
    before.activeForm !== after.activeForm ||
    before.owner !== after.owner ||
    !sameNumberList(before.blockedBy, after.blockedBy) ||
    !sameRecord(before.metadata, after.metadata) ||
    JSON.stringify(before.timebox ?? null) !== JSON.stringify(after.timebox ?? null) ||
    JSON.stringify(before.runs ?? null) !== JSON.stringify(after.runs ?? null)
  );
}

function withTasks(document: TaskDocument, tasks: Task[], nextId = document.nextId): TaskDocument {
  return { ...document, tasks, nextId };
}

/** Merge incoming metadata over a base; a `null` value deletes its key. */
function mergeMetadata(
  base: Record<string, unknown> | undefined,
  incoming: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const merged: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(incoming)) {
    if (value === null) delete merged[key];
    else merged[key] = value;
  }
  return Object.keys(merged).length ? merged : undefined;
}

/** Copy the optional scalar fields an item may set onto a task, in place. */
function assignScalars(target: Task, item: TaskItemMutation): void {
  if (item.subject !== undefined) target.subject = item.subject;
  if (item.description !== undefined) target.description = item.description;
  if (item.activeForm !== undefined) target.activeForm = item.activeForm;
  if (item.owner !== undefined) target.owner = item.owner;
  if (item.metadata !== undefined) {
    const merged = mergeMetadata(target.metadata, item.metadata);
    if (merged === undefined) delete target.metadata;
    else target.metadata = merged;
  }
}

/**
 * Working state threaded item to item, so entry N observes every effect of
 * entries 1..N-1. `refIds` and `failedRefs` are what make the cascade work:
 * refs resolve backward only, so an entry that names a failed sibling is always
 * processed after the failure that killed it.
 */
interface UpsertContext {
  checks?: ReadonlyMap<number, CompletionCheck>;
  tasks: Task[];
  positions: Map<number, number>;
  nextId: number;
  maxTasks: number;
  /** Person zone captured into new timeboxes; UTC when absent. */
  timeZone?: string;
  refIds: Map<string, number>;
  failedRefs: Map<string, number>;
}

type Resolved = { ok: true; id: number } | { ok: false; message: string };

function resolveDep(context: UpsertContext, field: string, token: DepToken): Resolved {
  if (typeof token === 'number') return { ok: true, id: token };
  if (!REF_PATTERN.test(token)) {
    return { ok: false, message: `${field}: "${token}" is not a valid ref; pass an existing task id as a number` };
  }
  const id = context.refIds.get(token);
  if (id !== undefined) return { ok: true, id };
  const failedAt = context.failedRefs.get(token);
  if (failedAt !== undefined) {
    return { ok: false, message: `${field}: ref "${token}" refers to item[${failedAt}], which failed` };
  }
  return {
    ok: false,
    message: `${field}: unknown ref "${token}"; a ref must be declared by an earlier entry in the same call`,
  };
}

type ItemResult = { ok: true; outcome: UpsertItemOutcome } | { ok: false; message: string };

function fail(message: string): ItemResult {
  return { ok: false, message };
}

/** Standing work never finishes, so a dependency on it would block forever. */
function standingBlockerError(field: string, dep: Task): string | undefined {
  return isStanding(dep)
    ? `${field}: #${dep.id} is standing work; it never finishes, so it cannot block tasks`
    : undefined;
}

/** Structural checks that apply to every entry, whichever kind it is. */
function checkShape(context: UpsertContext, item: TaskItemMutation): string | undefined {
  if (item.ref !== undefined) {
    if (item.id !== undefined) return 'ref is only valid when creating a task; drop the id, or drop the ref';
    if (!REF_PATTERN.test(item.ref)) {
      return `ref "${item.ref}" is invalid: a ref must start with a letter and contain only letters, digits, - or _`;
    }
    const owner = context.refIds.get(item.ref) !== undefined || context.failedRefs.has(item.ref);
    if (owner) return `duplicate ref "${item.ref}": it was already declared by an earlier entry`;
  }
  if (item.note !== undefined) {
    if (item.id === undefined) return 'note is only valid when updating an existing task';
    if (typeof item.note !== 'string' || item.note.length > MAX_RUN_DETAIL_LENGTH) {
      return `note must be a string of at most ${MAX_RUN_DETAIL_LENGTH} characters`;
    }
  }
  if (item.reportedRef !== undefined) {
    if (item.id === undefined) return 'reportedRef is only valid when updating an existing task';
    if (typeof item.reportedRef !== 'string' || item.reportedRef.length > MAX_RUN_DETAIL_LENGTH) {
      return `reportedRef must be a string of at most ${MAX_RUN_DETAIL_LENGTH} characters`;
    }
  }
  return undefined;
}

function applyCreateItem(context: UpsertContext, item: TaskItemMutation, index: number, now: string): ItemResult {
  if (item.subject === undefined) return fail('subject is required when the entry has no id');
  if (!item.subject.trim()) return fail('subject must not be blank');
  if (item.addBlockedBy !== undefined || item.removeBlockedBy !== undefined) {
    return fail('addBlockedBy / removeBlockedBy are only for an entry with an id; a new task uses blockedBy');
  }
  // A task created as a tombstone is invisible to every view and can never
  // leave `deleted`, so it would be a write-only black hole.
  if (item.status === DELETED_STATUS) {
    return fail('cannot create a task with status deleted; create it, then use action delete');
  }

  // Standing and one-off work each get their own `maxTasks` slots, so standing
  // work never crowds out one-off work.
  const input = item.timebox ?? undefined;
  const routine = typeof input === 'object' && input.target !== undefined;
  if (routine && item.status === 'completed') {
    return fail(
      'standing work cannot start completed; create it, then mark it in_progress and completed to record a run',
    );
  }
  const zone = safeZone(context.timeZone);
  const limitError = input === undefined ? undefined : timeboxError(input, Date.parse(now), zone);
  if (limitError) return fail(limitError);
  const taskCount = Number.isFinite(context.maxTasks)
    ? context.tasks.filter((task) => task.status !== DELETED_STATUS && isStanding(task) === routine).length
    : 0;
  if (taskCount >= context.maxTasks) {
    return fail(
      routine
        ? `standing task limit of ${context.maxTasks} reached; delete a standing task before adding another`
        : `task limit of ${context.maxTasks} reached; delete completed tasks first before creating new tasks`,
    );
  }

  const blockedBy: number[] = [];
  for (const token of item.blockedBy ?? []) {
    const resolved = resolveDep(context, 'blockedBy', token);
    if (!resolved.ok) return fail(resolved.message);
    const dep = context.tasks[context.positions.get(resolved.id) ?? -1];
    if (!dep) return fail(`blockedBy: #${resolved.id} not found`);
    if (dep.status === DELETED_STATUS) return fail(`blockedBy: #${resolved.id} is deleted`);
    const blockerError = standingBlockerError('blockedBy', dep);
    if (blockerError) return fail(blockerError);
    if (!blockedBy.includes(resolved.id)) blockedBy.push(resolved.id);
  }

  // No cycle check is needed: the id is freshly allocated, so nothing already
  // in the document can point at it yet.
  const created: Task = {
    id: context.nextId,
    subject: item.subject,
    status: item.status ?? 'pending',
    createdAt: now,
    updatedAt: now,
  };
  assignScalars(created, item);
  if (input !== undefined) created.timebox = toTimebox(input, now, zone);
  if (routine && created.status === 'in_progress') created.startedAt = now;
  if (blockedBy.length) created.blockedBy = blockedBy;

  context.nextId += 1;
  context.positions.set(created.id, context.tasks.length);
  context.tasks.push(created);
  if (item.ref) context.refIds.set(item.ref, created.id);

  return {
    ok: true,
    outcome: {
      index,
      kind: 'created',
      id: created.id,
      subject: created.subject,
      status: created.status,
      ...(item.ref ? { ref: item.ref } : {}),
      ...(blockedBy.length ? { blockedBy } : {}),
    },
  };
}

function applyUpdateItem(context: UpsertContext, item: TaskItemMutation, index: number, now: string): ItemResult {
  const id = item.id as number;
  const at = context.positions.get(id) ?? -1;
  if (at === -1) return fail(`#${id} not found`);
  if (item.blockedBy !== undefined) {
    return fail('blockedBy is only for a new entry; use addBlockedBy / removeBlockedBy on an entry that has an id');
  }
  const current = context.tasks[at];
  if (current.status === DELETED_STATUS) return fail(`#${id} is deleted; create a new task instead`);
  if (
    current.binding &&
    (item.subject !== undefined ||
      item.description !== undefined ||
      item.timebox !== undefined ||
      item.status === DELETED_STATUS)
  )
    return fail('Protected task definitions can only change through profile reconciliation.');
  const standing = isStanding(current);
  if (current.binding && !standing) return fail('Invalid protected timebox. Reconcile the profile before continuing.');
  let timebox: Timebox | undefined = current.timebox;
  let runs = current.runs;
  if (item.timebox === null) {
    if (standing) return fail('standing work keeps its timebox; delete the task to stop it');
    timebox = undefined;
  } else if (item.timebox !== undefined) {
    const raw = typeof item.timebox === 'string' ? { window: item.timebox } : item.timebox;
    if (raw.target !== undefined && !standing) {
      return fail('standing target is set at creation; delete this task and create a new one to change it');
    }
    // Standing work keeps its target when only the window or shift is sent.
    const input = standing ? { ...raw, target: raw.target ?? current.timebox?.target } : raw;
    const zone = safeZone(context.timeZone);
    const limitError = timeboxError(input, Date.parse(now), zone);
    if (limitError) return fail(limitError);
    const fresh = toTimebox(input, now, zone);
    if (current.timebox && fresh.window === current.timebox.window && fresh.shift === current.timebox.shift) {
      // Same window: keep the anchor so the counter does not restart.
      timebox = { ...current.timebox, ...(fresh.target !== undefined ? { target: fresh.target } : {}) };
    } else {
      timebox = fresh;
      if (runs) runs = { ...runs, window: 0, count: 0 };
    }
  }

  const hasMutation =
    item.subject !== undefined ||
    item.description !== undefined ||
    item.activeForm !== undefined ||
    item.status !== undefined ||
    item.owner !== undefined ||
    item.metadata !== undefined ||
    item.timebox !== undefined ||
    Boolean(item.addBlockedBy?.length) ||
    Boolean(item.removeBlockedBy?.length);
  if (!hasMutation) {
    return fail(
      'nothing to change: provide at least one of subject, description, activeForm, status, owner, metadata, timebox, addBlockedBy, or removeBlockedBy',
    );
  }

  // The Task Space overlay commits free text from an inline editor, so a blank
  // subject reaches the reducer as a real update rather than as a missing
  // field. Persisting it would leave an unidentifiable row.
  if (item.subject !== undefined && !item.subject.trim()) return fail('subject must not be blank');

  let newStatus = current.status;
  let routineRun = false;
  if (item.status !== undefined) {
    if (item.status === DELETED_STATUS && isDelegationActive(current)) {
      return fail(`#${id} has a running delegation; cancel it before deleting`);
    }
    if (standing && item.status === 'completed') {
      // Recording only from in_progress makes a retried completion a refusal
      // instead of a second run.
      if (isDelegationActive(current)) {
        if (current.binding) return fail('Wait for delegation to finish, then submit execution evidence for review.');
        return fail(`#${id} is delegated; its run is recorded when the delegation finishes`);
      }
      if (current.status !== 'in_progress') {
        return fail(`#${id} is standing work; mark it in_progress first, then completed, to record a run`);
      }
      routineRun = true;
    } else if (!isTransitionValid(current.status, item.status)) {
      return fail(`illegal transition ${current.status} -> ${item.status}`);
    }
    newStatus = item.status;
  }

  let newBlockedBy = current.blockedBy ? [...current.blockedBy] : [];
  for (const token of item.removeBlockedBy ?? []) {
    const resolved = resolveDep(context, 'removeBlockedBy', token);
    if (!resolved.ok) return fail(resolved.message);
    // Removing an id that is not there is a well-defined no-op, so unlike the
    // add path this deliberately skips the existence check.
    newBlockedBy = newBlockedBy.filter((dep) => dep !== resolved.id);
  }
  for (const token of item.addBlockedBy ?? []) {
    const resolved = resolveDep(context, 'addBlockedBy', token);
    if (!resolved.ok) return fail(resolved.message);
    if (resolved.id === id) return fail(`cannot block #${id} on itself`);
    const dep = context.tasks[context.positions.get(resolved.id) ?? -1];
    if (!dep) return fail(`addBlockedBy: #${resolved.id} not found`);
    if (dep.status === DELETED_STATUS) return fail(`addBlockedBy: #${resolved.id} is deleted`);
    const blockerError = standingBlockerError('addBlockedBy', dep);
    if (blockerError) return fail(blockerError);
    if (!newBlockedBy.includes(resolved.id)) newBlockedBy.push(resolved.id);
  }

  let updated: Task = { ...current, status: newStatus };
  assignScalars(updated, item);
  if (timebox) updated.timebox = timebox;
  else delete updated.timebox;
  if (runs) updated.runs = runs;
  if (newBlockedBy.length) updated.blockedBy = newBlockedBy;
  else delete updated.blockedBy;
  if (routineRun && current.binding) {
    const check = context.checks?.get(index);
    if (!check || !current.startedAt)
      return fail(
        'Protected task requires a current run and session reviewer. Submit execution evidence in the session.',
      );
    const hashes = check(current, Date.parse(now));
    if (typeof hashes === 'string') return fail(hashes);
    if (
      context.tasks.some((task) =>
        task.credits?.some((credit) => credit.evidenceHashes.some((hash) => hashes.includes(hash))),
      )
    )
      return fail('Evidence already credited. Cite distinct records for this run.');
    updated.credits = [
      ...(current.credits ?? []),
      {
        ...(current.binding.objectiveRef && { objectiveRef: current.binding.objectiveRef }),
        ...(current.binding.metricRef && { metricRef: current.binding.metricRef }),
        definition: current.binding.definition,
        startedAt: current.startedAt,
        completedAt: now,
        evidenceHashes: hashes,
      },
    ];
  }
  if (routineRun) {
    updated = {
      ...updated,
      status: 'pending',
      runs: recordTimeboxRun(updated, now, {
        startedAt: current.startedAt,
        note: item.note,
        reportedRef: item.reportedRef,
      }),
    };
  }
  // A standing run is timed from entering in_progress; edits during the run keep its start.
  if (standing && updated.status === 'in_progress') {
    if (current.status !== 'in_progress' || !updated.startedAt) updated.startedAt = now;
  } else delete updated.startedAt;

  // Check the replacement edges without resurrecting removed edges or publishing a failed item.
  if (
    item.addBlockedBy?.length &&
    hasDependencyCycle(context.positions.keys(), (node) =>
      node === id ? newBlockedBy : context.tasks[context.positions.get(node) ?? -1]?.blockedBy,
    )
  ) {
    return fail('addBlockedBy would create a cycle in the blockedBy graph');
  }

  const changed = taskChanged(current, updated);
  if (changed) updated.updatedAt = now;
  context.tasks[at] = updated;

  return {
    ok: true,
    outcome: changed
      ? {
          index,
          kind: 'updated',
          id,
          fromStatus: current.status,
          toStatus: updated.status,
          ...(routineRun ? { timeboxRun: true as const } : {}),
        }
      : { index, kind: 'unchanged', id, status: newStatus },
  };
}

/**
 * Apply every entry in request order, threading the document.
 *
 * Each entry lands completely or not at all: a create whose dependencies fail
 * is not kept dependency-free, because handing back an unblocked task the
 * caller asked to be blocked is a lie it may immediately act on.
 */
function applyUpsert(
  document: TaskDocument,
  items: TaskItemMutation[],
  now: string,
  maxTasks: number,
  timeZone: string | undefined,
  checks?: ReadonlyMap<number, CompletionCheck>,
): ApplyResult {
  const context: UpsertContext = {
    checks,
    tasks: [...document.tasks],
    positions: new Map(document.tasks.map((task, index) => [task.id, index])),
    nextId: document.nextId,
    maxTasks,
    ...(timeZone ? { timeZone } : {}),
    refIds: new Map(),
    failedRefs: new Map(),
  };
  const outcomes: UpsertItemOutcome[] = [];
  let applied = 0;

  for (const [index, item] of items.entries()) {
    const shapeError = checkShape(context, item);
    const result = shapeError
      ? fail(shapeError)
      : item.id === undefined
        ? applyCreateItem(context, item, index, now)
        : applyUpdateItem(context, item, index, now);

    if (result.ok) {
      outcomes.push(result.outcome);
      applied += 1;
      continue;
    }
    // A ref whose owner failed must not read as a typo to the entries that
    // depend on it, so the dead ref is recorded rather than left unknown.
    if (item.ref && REF_PATTERN.test(item.ref) && !context.refIds.has(item.ref)) {
      context.failedRefs.set(item.ref, index);
    }
    outcomes.push({
      index,
      kind: 'failed',
      message: result.message,
      ...(item.id === undefined ? {} : { id: item.id }),
      ...(item.ref ? { ref: item.ref } : {}),
    });
  }

  return {
    // Nothing applied means nothing to write: returning the original object by
    // reference keeps the caller's write-skip path identical to a hard error.
    document: applied > 0 ? withTasks(document, context.tasks, context.nextId) : document,
    op: { kind: 'upsert', items: outcomes, applied, failed: outcomes.length - applied },
  };
}

/**
 * Pure reducer: (document, action, params) -> (document, op).
 *
 * All validation is in-line: structural guards plus state-aware checks
 * (transition legality, dangling or deleted blockedBy, self-block, cycles,
 * in-flight delegations). The caller owns persistence and formatting.
 */
export function applyTaskMutation(
  document: TaskDocument,
  action: ReducerAction,
  params: TaskMutationParams,
  now: string = new Date().toISOString(),
  maxTasks = Number.POSITIVE_INFINITY,
  timeZone?: string,
  profileKey?: string,
  checks?: ReadonlyMap<number, CompletionCheck>,
): ApplyResult {
  switch (action) {
    case 'upsert': {
      const items = params.tasks;
      const reconcile = params.reconcile;
      if (!Array.isArray(items) || (items.length === 0 && !reconcile)) {
        return errorResult(
          document,
          'upsert requires a non-empty tasks array, e.g. {"action":"upsert","tasks":[{"subject":"Write tests"}]}',
        );
      }
      if (items.length > MAX_UPSERT_ITEMS) {
        return errorResult(
          document,
          `upsert accepts at most ${MAX_UPSERT_ITEMS} entries per call (received ${items.length})`,
        );
      }
      if (reconcile) {
        const expectedToken = profileKey ? standingReviewToken(document.tasks, profileKey) : undefined;
        if (!expectedToken || reconcile.reviewToken !== expectedToken) {
          return errorResult(
            document,
            'stale or unavailable reviewToken: review all tasks.reviewStanding() pages before reconciling',
          );
        }
        const applied = applyUpsert(document, items, now, maxTasks, timeZone, checks);
        if (applied.op.kind === 'error') return errorResult(document, applied.op.message);
        if (applied.op.kind === 'upsert' && applied.op.failed > 0) {
          return errorResult(
            document,
            `reconcile upsert failed atomically (${applied.op.failed} failed): ${formatUpsertFailure(applied.op)}`,
            'batch_rejected',
          );
        }
        const nextDocument: TaskDocument = {
          ...applied.document,
          routineCoverage: {
            profileKey: profileKey!,
            standingSignature: standingSignature(applied.document.tasks),
            sufficient: reconcile.sufficient,
            verifiedAt: now,
          },
        };
        return {
          document: nextDocument,
          op: applied.op.kind === 'upsert' ? { ...applied.op, reconciled: true } : applied.op,
        };
      }
      return applyUpsert(document, items, now, maxTasks, timeZone, checks);
    }

    case 'list': {
      return {
        document,
        op: {
          kind: 'list',
          includeDeleted: params.includeDeleted === true,
          ...(params.status !== undefined ? { statusFilter: params.status } : {}),
        },
      };
    }

    case 'get': {
      if (params.id === undefined) return errorResult(document, 'id required for get');
      const task = document.tasks.find((candidate) => candidate.id === params.id);
      if (!task) return errorResult(document, `#${params.id} not found`, 'task_not_found');
      return { document, op: { kind: 'get', task } };
    }

    case 'delete': {
      if (params.id === undefined) return errorResult(document, 'id required for delete');
      const index = document.tasks.findIndex((task) => task.id === params.id);
      if (index === -1) return errorResult(document, `#${params.id} not found`, 'task_not_found');
      const current = document.tasks[index];
      if (current.binding)
        return errorResult(document, 'Remove protected tasks through profile reconciliation.', 'write_forbidden');
      if (current.status === DELETED_STATUS) return errorResult(document, `#${current.id} is already deleted`);
      if (isDelegationActive(current)) {
        return errorResult(document, `#${current.id} has a running delegation; cancel it before deleting`);
      }

      const tasks = [...document.tasks];
      tasks[index] = { ...current, status: DELETED_STATUS, updatedAt: now };
      return {
        document: withTasks(document, tasks),
        op: { kind: 'delete', id: current.id, subject: current.subject },
      };
    }

    case 'clear': {
      const active = document.tasks.filter(isDelegationActive);
      if (active.length > 0) {
        const ids = active.map((task) => `#${task.id}`).join(', ');
        return errorResult(document, `cannot clear while delegations are running (${ids}); cancel them first`);
      }
      const unfinished = document.tasks.filter(
        (task) => !isStanding(task) && task.status !== DELETED_STATUS && task.status !== 'completed',
      );
      if (unfinished.length > 0 && params.force !== true) {
        const ids = unfinished.map((task) => `#${task.id}`).join(', ');
        return errorResult(
          document,
          `cannot clear while tasks are unfinished (${ids}); complete or delete them, or pass force: true to drop them`,
        );
      }
      // Standing work survives clear with its history. Every
      // other task goes, so any blockedBy they kept would only name removed ids.
      // nextId keeps counting even after a full clear, so an id never names two tasks.
      const kept = document.tasks
        .filter((task) => task.binding || (isStanding(task) && task.status !== DELETED_STATUS))
        .map(({ blockedBy: _blockedBy, ...task }) => task);
      return {
        document: withTasks(document, kept, document.nextId),
        op: {
          kind: 'clear',
          // Tombstones were already gone from every view, so they are not counted as cleared.
          count:
            document.tasks.filter((task) => task.status !== DELETED_STATUS).length -
            kept.filter((task) => task.status !== DELETED_STATUS).length,
          ...(kept.length ? { kept: kept.length } : {}),
        },
      };
    }
  }
}
