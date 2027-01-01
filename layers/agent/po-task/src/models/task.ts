import type {
  PoMeasurementMetricRef,
  PoMeasurementObjectiveRef,
  TaskOutcomeObligation,
} from '@agimon-ai/po-core/hubChannel';
/**
 * Domain types for the file-backed task store.
 *
 * The on-disk document is the durable source of truth (unlike rpiv-todo, which
 * replayed state from the transcript). Every field here round-trips through
 * JSON, so nothing may hold non-serializable values.
 */
import { sha256 } from '@agimon-ai/po-core/runtimeIdentity';
import type { InlineAgent } from '@agimon-ai/po-session/delegation';

import { ROUTINE_RUN_LIMIT_MS, STALE_TASK_MS } from '../constants/task';
import { runsInWindow, timeboxWindow, type Timebox, type TimeboxInput, type TimeboxRuns } from './timebox';

export type TaskStatus = 'pending' | 'in_progress' | 'completed' | 'failed' | 'deleted';

export const DELETED_STATUS: TaskStatus = 'deleted';

export type TaskAction =
  | 'upsert'
  | 'list'
  | 'reviewStanding'
  | 'active'
  | 'search'
  | 'get'
  | 'delete'
  | 'clear'
  | 'assign'
  | 'cancel';

export type DelegationState = 'requested' | 'running' | 'completed' | 'failed' | 'cancelled';

/** Terminal result of a delegated subagent run, copied off the delegation response. */
export interface DelegationResult {
  status: string;
  output?: string;
  outputPath?: string;
  sessionFile?: string;
  error?: string;
  durationMs?: number;
  toolCount?: number;
}

/**
 * Delegation bookkeeping attached to a task that was handed to a subagent.
 *
 * `pid` is the harness process that owns the run: it is the only way to tell an
 * genuinely-running delegation from one orphaned by a harness crash, since the
 * child dies with its parent but the file survives.
 */
export interface TaskDelegation {
  requestId: string;
  agent: string;
  /** The named run identity minted by the delegation provider, not the agent definition. */
  identity?: string;
  state: DelegationState;
  sessionId?: string;
  pid?: number;
  runId?: string;
  model?: string;
  startedAt?: string;
  endedAt?: string;
  result?: DelegationResult;
  cancelRequested?: boolean;
  /** Only pending is safe to replay. */
  delivery?: 'pending' | 'uncertain' | 'admitted';
  /** Parent modes when the task was delegated, so its result is tagged where it was launched. */
  originModes?: string[];
  /** Plan flavor when the task was delegated in Plan mode. */
  planFlavor?: string;
}

export interface TaskBinding {
  objectiveRef?: PoMeasurementObjectiveRef;
  metricRef?: PoMeasurementMetricRef;
  key: string;
  definition: string;
  subject: string;
  description: string;
  target: number;
  timezone: string;
}

export function taskProgress(task: Task, now: number) {
  const box = task.timebox;
  if (!box?.target || task.status === 'deleted') return undefined;
  const { counter, start, end } = timeboxWindow(box, now);
  const count = runsInWindow(task, counter);
  return { count, target: box.target, due: Math.max(0, box.target - count), start, end };
}

/**
 * Store-owned explicit space artifact link attached to a task.
 * Never inferred from free text, metadata, or tool input.
 */
export interface TaskArtifactLink {
  readonly spaceId: string;
  readonly path: string;
  readonly partition?:
    | { readonly kind: 'root' }
    | { readonly kind: 'personal-in-space'; readonly parentSpaceId: string };
}

export type { TaskOutcomeObligation } from '@agimon-ai/po-core/hubChannel';

export interface Task {
  outcomeObligations?: TaskOutcomeObligation[];
  /** Session-service owned. Never accepted from tool input or metadata. */
  binding?: TaskBinding;
  /** Store-owned explicit typed space artifact links. Never accepted from tool input or metadata. */
  artifactLinks?: TaskArtifactLink[];
  credits?: {
    origin?: Pick<TaskCompletionEvent, 'workspaceId' | 'sessionId' | 'positionId' | 'tenureId'>;
    objectiveRef?: PoMeasurementObjectiveRef;
    metricRef?: PoMeasurementMetricRef;
    definition: string;
    startedAt: string;
    completedAt: string;
    evidenceHashes: string[];
  }[];
  id: number;
  subject: string;
  description?: string;
  activeForm?: string;
  status: TaskStatus;
  /** Store-owned current completion, independent of standing run credits. */
  completedAt?: string;
  completionTransitionId?: string;
  blockedBy?: number[];
  owner?: string;
  metadata?: Record<string, unknown>;
  createdAt?: string;
  updatedAt?: string;
  delegation?: TaskDelegation;
  /** Window the task should finish in; with `target` it is standing work that rolls and never finishes. */
  timebox?: Timebox;
  /** Runs recorded on standing work. Written only by `recordTimeboxRun`, never by tool input. */
  runs?: TimeboxRuns;
  /** When standing work last entered `in_progress`; removed when it leaves. Store-owned, never tool input. */
  startedAt?: string;
}

export const STORE_SCHEMA_VERSION = 1;

/** Durable reconciliation stamp tying standing tasks to the reviewed applied profile playbook. */
export interface TaskRoutineCoverage {
  readonly profileKey: string;
  readonly standingSignature: string;
  readonly sufficient: boolean;
  readonly verifiedAt: string;
}

export interface TaskReconcileInput {
  readonly sufficient: boolean;
  readonly reviewToken: string;
}

export interface TaskCompletionEvent {
  transitionId: string;
  taskId: number;
  kind: 'task_completed' | 'task_reopened';
  occurredAt: string;
  workspaceId: string;
  sessionId: string;
  positionId?: string;
  tenureId?: string;
}

/** The complete on-disk document. `rev` increments on every committed write. */
export interface TaskDocument {
  version: number;
  rev: number;
  nextId: number;
  tasks: Task[];
  routineCoverage?: TaskRoutineCoverage;
  completionEvents?: TaskCompletionEvent[];
  completionCoverage?: 'partial' | 'complete';
}

/** Only definition fields affect coverage. Runtime status, delegation, focus and runs do not. */
export function standingDefinitions(tasks: readonly Task[]) {
  return tasks
    .filter((task) => task.status !== DELETED_STATUS && task.timebox?.target !== undefined)
    .toSorted((a, b) => a.id - b.id)
    .map((task) => {
      const { window, shift, target, zone, anchor } = task.timebox!;
      const objectiveId = task.metadata?.['objectiveId'];
      return {
        id: task.id,
        subject: task.subject,
        description: task.description,
        timebox: { window, shift, target, zone, anchor },
        ...(typeof objectiveId === 'string' ? { objectiveId } : {}),
        ...(task.blockedBy?.length ? { blockedBy: task.blockedBy.toSorted((a, b) => a - b) } : {}),
      };
    });
}

export function standingSignature(tasks: readonly Task[]): string {
  return 'standing-v1:' + sha256(JSON.stringify(standingDefinitions(tasks)));
}

export function standingReviewToken(tasks: readonly Task[], profileKey: string): string {
  return 'review-v1:' + sha256(JSON.stringify([profileKey, standingSignature(tasks)]));
}

export function emptyDocument(): TaskDocument {
  return { version: STORE_SCHEMA_VERSION, rev: 0, nextId: 1, tasks: [] };
}

/**
 * A dependency target inside an upsert item: an existing task id, or the `ref`
 * of a task created earlier in the same call.
 *
 * Refs must start with a letter (see `REF_PATTERN`), so a ref is structurally
 * unconfusable with a stringified id and the discrimination is just `typeof`.
 */
export type DepToken = number | string;

/**
 * One entry of an `upsert` call. No `id` creates a task; an `id` updates one.
 *
 * `blockedBy` (absolute set) is create-only and `addBlockedBy`/`removeBlockedBy`
 * (additive merge) are update-only, matching the split the two former actions
 * had. A field used against the wrong kind fails that item rather than being
 * silently ignored.
 */
export interface TaskItemMutation {
  id?: number;
  ref?: string;
  subject?: string;
  description?: string;
  activeForm?: string;
  status?: TaskStatus;
  blockedBy?: DepToken[];
  addBlockedBy?: DepToken[];
  removeBlockedBy?: DepToken[];
  owner?: string;
  metadata?: Record<string, unknown>;
  /** Shorthand window string or `{ window, shift?, target? }`. `null` clears it on update. */
  timebox?: string | TimeboxInput | null;
  /** Optional bounded completion note recorded on standing `in_progress -> completed` transitions. */
  note?: string;
  /** Optional bounded self-reported reference recorded on standing `in_progress -> completed` transitions. */
  reportedRef?: string;
  /** Cite current-run execution record IDs when completing protected work. */
  evidence?: string[];
}

/**
 * What one upsert item did. `index` is its position in the request array, so a
 * model reading a partial result can tell which entries still need resending.
 *
 * `message` is unprefixed: the `item[N] failed:` framing belongs to the
 * formatter, because the Task Space overlay shows this text on its own.
 */
export type UpsertItemOutcome =
  | {
      index: number;
      kind: 'created';
      id: number;
      subject: string;
      status: TaskStatus;
      ref?: string;
      blockedBy?: number[];
    }
  | {
      index: number;
      kind: 'updated';
      id: number;
      fromStatus: TaskStatus;
      toStatus: TaskStatus;
      /** A run of standing work was recorded and the task returned to pending. */
      timeboxRun?: true;
    }
  | { index: number; kind: 'unchanged'; id: number; status: TaskStatus }
  | { index: number; kind: 'failed'; message: string; id?: number; ref?: string };

/** Which tasks an upsert touched, so renderResult names them instead of guessing. */
export interface UpsertSummary {
  /** Ids of applied entries, in request order. A failed entry contributes nothing. */
  applied: number[];
  failed: number;
}

/** One task-to-agent handoff inside a native assignment batch. */
export interface TaskAssignment {
  id: number;
  agent: string;
  inlineAgent?: InlineAgent;
  instructions?: string;
  relevantFiles?: string[];
  priorFindings?: string;
  model?: string;
  context?: 'fresh' | 'fork';
}

/** Which assignment entries started, so renderResult can show one consolidated batch. */
export interface AssignmentSummary {
  /** Ids of successful entries, in request order. A failed entry contributes nothing. */
  assigned: number[];
  failed: number;
}

/**
 * Open-shape input bag the reducer accepts. The index signature lets the
 * runtime pass a TypeBox `Static<typeof TaskParamsSchema>` through without
 * casting each field.
 *
 * Per-task fields live on `tasks[]`, not here: a top-level `subject` or
 * `status` would be ambiguous once one call can carry many tasks.
 */
export interface TaskMutationParams {
  [key: string]: unknown;
  tasks?: TaskItemMutation[];
  /** `assign` only: independent task-to-agent handoffs dispatched by one tool call. */
  assignments?: TaskAssignment[];
  /** `list` filter only. To set a status, upsert the task by id. */
  status?: TaskStatus;
  /** `get`, `delete`, and `cancel` only. Assign ids live in `assignments[]`. */
  id?: number;
  includeDeleted?: boolean;
  /** `clear` only: also drop unfinished tasks (pending, in_progress, failed). */
  force?: boolean;
  /** `upsert` only: atomic all-or-nothing routine reconciliation stamp fenced by `reviewToken`. */
  reconcile?: TaskReconcileInput;
}

/** Snapshot returned under a tool result's `details` for renderResult. */
export interface TaskDetails {
  action: TaskAction;
  params: Record<string, unknown>;
  tasks: Task[];
  nextId: number;
  rev: number;
  reviewToken?: string;
  error?: string;
  upsert?: UpsertSummary;
  assignment?: AssignmentSummary;
}

/**
 * A delegation is "live" while the owning run may still produce a response.
 *
 * Takes the delegation shape rather than `Task` so the cockpit's `WebTask`,
 * which carries the state as a plain string, answers the question the same way
 * the store does.
 */
export function isDelegationActive(task: { delegation?: { state?: string } }): boolean {
  const state = task.delegation?.state;
  return state === 'requested' || state === 'running';
}

/** When undelegated `in_progress` work turns stale, or undefined when it never will (other status, delegated, no `updatedAt`). */
export function staleAt(task: Pick<Task, 'status' | 'updatedAt' | 'delegation'>): number | undefined {
  if (task.status !== 'in_progress' || isDelegationActive(task) || !task.updatedAt) return undefined;
  const touchedAt = Date.parse(task.updatedAt);
  return Number.isFinite(touchedAt) ? touchedAt + STALE_TASK_MS + 1 : undefined;
}

/** Undelegated `in_progress` work untouched for more than `STALE_TASK_MS`. */
export function isStaleInProgress(task: Pick<Task, 'status' | 'updatedAt' | 'delegation'>, at: number): boolean {
  const due = staleAt(task);
  return due !== undefined && at >= due;
}

/** When an undelegated standing run in progress is owed a wrap-up reminder, or undefined when none applies. */
export function wrapUpAt(
  task: Pick<Task, 'status' | 'startedAt' | 'delegation'> & { timebox?: { target?: number } },
): number | undefined {
  if (task.status !== 'in_progress' || task.timebox?.target === undefined || isDelegationActive(task)) return undefined;
  const startedAt = task.startedAt ? Date.parse(task.startedAt) : Number.NaN;
  return Number.isFinite(startedAt) ? startedAt + ROUTINE_RUN_LIMIT_MS : undefined;
}
