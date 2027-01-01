import type { PoCodemodeNamespace } from '@agimon-ai/po-core/codemode';

import { TASK_ERROR_CODES, TaskError, type TaskErrorCode } from '../../dataTypes/taskErrors';
import type { TaskDocument } from '../../models/task';
import { ActivePages } from '../contextContribution';
import { createTaskObligationService } from '../taskObligation';
import { cardParams } from '../taskResult';
import { MSG_MAIN_AGENT_ONLY, reducerAction, runTaskAction } from '../taskTool';
import type { TaskNamespaceOptions } from './type';

function taskFailure(details: unknown, message: string) {
  const code = (details as { code?: TaskErrorCode } | undefined)?.code;
  return code ? new TaskError({ code, message }) : new Error(message);
}

const DECLARATIONS = `type TaskStatus = 'pending' | 'in_progress' | 'completed' | 'failed' | 'deleted';

type DelegationState = 'requested' | 'running' | 'completed' | 'failed' | 'cancelled';

interface DelegationResult {
  status: string;
  output?: string;
  outputPath?: string;
  sessionFile?: string;
  error?: string;
  durationMs?: number;
  toolCount?: number;
}

interface TaskDelegation {
  requestId: string;
  agent: string;
  identity?: string;
  state: DelegationState;
  sessionId?: string;
  pid?: number;
  runId?: string;
  model?: string;
  startedAt?: string;
  endedAt?: string;
  result?: DelegationResult;
}

/** A stored timebox. The counter and current window are derived from anchor, window, shift and now. */
interface Timebox {
  /** Duration (30m, 2h, 1d, 1w) or cutoff (UTC ISO, local YYYY-MM-DD, local HH:MM). */
  window: string;
  /** Roll step once a window ends; absent means the default for the window form. */
  shift?: string;
  /** Standing work only: runs due per window. */
  target?: number;
  /** When the timebox was set; window 1 starts here. */
  anchor: string;
  /** IANA zone local forms are read in. */
  zone: string;
}

/** Written by the store when a standing run is recorded; never set it yourself. */
interface TimeboxRuns {
  total: number;
  lastDoneAt: string;
  /** Counter of the window that count belongs to. */
  window: number;
  count: number;
  lastStartedAt?: string;
  lastNote?: string;
  lastReportedRef?: string;
}

interface TaskRoutineCoverage {
  profileKey: string;
  standingSignature: string;
  sufficient: boolean;
  verifiedAt: string;
}

interface TaskOutcomeObligation {
  obligationId: string;
  dispatchKey: string;
  kind: 'subagent' | 'network_ask' | 'network_send';
  state: 'pending_dispatch' | 'awaiting_return' | 'review_ready' | 'verified' | 'blocked' | 'reassigned' | 'cancelled';
  deliveryState: 'pending' | 'uncertain' | 'admitted';
  expectedOutcome: string;
  followUpAt: string;
  dueAt?: string;
  targetSessionId?: string;
  lastCheckedAt?: string;
  reviewBucket?: string;
  evidenceRef?: string;
  createdAt: string;
  updatedAt: string;
}
interface OutcomeKey { taskId: number; dispatchKey: string }
interface Task {
  outcomeObligations?: TaskOutcomeObligation[];
  id: number;
  subject: string;
  description?: string;
  activeForm?: string;
  status: TaskStatus;
  blockedBy?: number[];
  owner?: string;
  metadata?: Record<string, unknown>;
  createdAt?: string;
  updatedAt?: string;
  delegation?: TaskDelegation;
  timebox?: Timebox;
  runs?: TimeboxRuns;
  /** When a standing run entered in_progress; set by the store, never sent. */
  startedAt?: string;
}

interface TaskDocument {
  version: number;
  rev: number;
  nextId: number;
  tasks: Task[];
  routineCoverage?: TaskRoutineCoverage;
}
interface TaskListFilter {
  /** Just this status. 'completed' and 'deleted' page newest first. */
  status?: TaskStatus;
  /** Append completed tasks, newest first, after open work. */
  includeCompleted?: boolean;
  includeDeleted?: boolean;
  /** Only pending tasks with no open blockers. */
  ready?: boolean;
  /** Rows per page, 1 to 50. Default 15. */
  limit?: number;
  /** From the previous page. A stale handle, or a changed filter or limit, refreshes page one. */
  continuation?: string;
}
interface TaskListRow {
  id: number;
  subject: string;
  status: TaskStatus;
  /** Pending with no open blockers. */
  ready: boolean;
  /** Pending whose open blockers are all in progress or ready. */
  next?: true;
  /** Open tasks downstream of this one. */
  unblocksCount?: number;
  activeForm?: string;
  owner?: string;
  /** Open blockers only. */
  blockedBy?: number[];
  moreBlockers?: number;
  failedBlockers?: number[];
  timebox?: string;
  delegation?: { agent: string; state: DelegationState; error?: string };
}
/** Frontier order: in_progress, ready and blocking failed, next dependents, other failed, deeper blocked, then completed. */
interface TaskListPage {
  action: 'list';
  rev: number;
  page: number;
  pages: number;
  limit: number;
  total: number;
  shown: number;
  /** Matching rows not on this page. */
  omitted: number;
  /** Completed tasks left out of this view. */
  completedHidden: number;
  blocked: number;
  due: number;
  satisfied: number;
  frontier: { working: number; ready: number; next: number };
  tasks: TaskListRow[];
  continuation?: string;
  previous?: string;
  refreshed?: boolean;
}
interface TaskSearchPage {
  action: 'search';
  date: string;
  zone: string;
  rev: number;
  total: number;
  tasks: { id: number; subject: string; status: TaskStatus; ready: boolean; at: string }[];
  /** Matches still to follow, not counting earlier pages. */
  omitted: number;
  continuation?: string;
  changed: boolean;
  refresh?: string;
}
interface TaskItem {
  /** Existing task id to change. Omit to create; an unknown id fails only that entry. */
  id?: number | string;
  /** Temporary name so a LATER entry in the same call can list it in blockedBy. Never stored. */
  ref?: string;
  /** Short and imperative. Required when creating. */
  subject?: string;
  /** The durable brief handed to a subagent on assign. */
  description?: string;
  /** Present-continuous label shown while in_progress, such as 'writing tests'. */
  activeForm?: string;
  status?: TaskStatus;
  /** For a NEW entry: task ids or earlier refs. */
  blockedBy?: (number | string)[];
  /** For an entry with an id: dependencies to add or remove. */
  addBlockedBy?: (number | string)[];
  removeBlockedBy?: (number | string)[];
  owner?: string;
  /** Merged into the task; a null value deletes that key. */
  metadata?: Record<string, unknown>;
  /**
   * A shorthand string ('2h', '17:00', '2026-05-01') or { window, shift?, target? }. target (1 to 24) makes
   * standing work that never finishes: set it when creating, since a one-off task cannot gain a target later,
   * though a standing task may change its target. null clears a one-off timebox.
   */
  timebox?: string | { window: string; shift?: string; target?: number } | null;
  /** Optional bounded completion note (max 240 chars) recorded on standing in_progress -> completed. */
  note?: string;
  /** Optional bounded self-reported reference (max 240 chars) recorded on standing in_progress -> completed. */
  reportedRef?: string;
  /** Cite current-run execution record IDs when completing protected work. */
  evidence?: string[];
}

interface TaskReconcileOptions {
  reconcile?: { sufficient: boolean; reviewToken: string };
}

interface TaskAssignment {
  /** A pending, unblocked task. */
  id: number | string;
  /** Exact name from team.agents() or subagent({ action: 'agents' }). */
  agent: string;
  /** A one-off agent defined here instead of a discovered one. */
  inlineAgent?: { systemPrompt: string; tools?: string[] };
  instructions?: string;
  /** Only files you actually read or located. */
  relevantFiles?: string[];
  /** Only verified facts, not directives. */
  priorFindings?: string;
  model?: string;
  context?: 'fresh' | 'fork';
}

/** What a write returns: the text the task tool would print, and the graph after the write. */
interface TaskWrite {
  message: string;
  rev:number;
  /** Read explicitly for the detached full board. Omitted when serializing the receipt. */
  document: TaskDocument;
  /** upsert only: ids that landed and how many entries failed. Nothing landing throws; a partial failure does not. */
  applied?: number[];
  failed?: number;
  /** assign only: ids now running and how many assignments failed. None starting throws; a partial failure does not. */
  assignment?: { assigned: number[]; failed: number };
}
declare const tasks: {
  /** The whole raw task graph, tombstones included, for scripting over the board. Prefer list for reading work. */
  snapshot(): Promise<TaskDocument>;
  /** Get one full task by ID, including undated or deleted records. Throws if absent. */
  get(id: number | string): Promise<Task>;
  /** Current tasks updated on a local YYYY-MM-DD (today by default). Repeat filters with continuation. */
  /** All dates, prerequisites first. An expired or stale handle refreshes page one. */
  active(options?: {limit?:number;continuation?:string}):Promise<{action:'active';page:number;pages:number;total:number;shown:number;offPage:number;completedHidden?:number;blocked:number;due:number;satisfied:number;frontier:{working:number;ready:number;next:number};tasks:{id:number;subject:string;status:TaskStatus;blockedBy?:number[];moreBlockers?:number}[];continuation?:string;previous?:string;refreshed?:boolean}>;
  search(filter?: { date?: string; query?: string; owner?: string; status?: TaskStatus; ready?: boolean; continuation?: string }): Promise<TaskSearchPage>;
  /** The sole source of reviewToken. Follow each continuation. Concatenate oversized definition JSON fragments by id. Only the final page can certify coverage. */
  reviewStanding(options?: { continuation?: string }): Promise<{
    tasks: Array<{ id: number; subject: string; description?: string; timebox: Timebox; objectiveId?: string; blockedBy?: number[] }>;
    total: number;
    fragment?: { id: number; offset: number; json: string; complete: boolean };
    continuation?: string;
    reviewToken?: string;
    unavailable?: string;
  }>;
  /** Open work in frontier order, a page at a time; completed tasks are hidden unless asked for. Use get(id) for full detail. */
  list(filter?: TaskListFilter): Promise<TaskListPage>;
  /**
   * Create or change tasks, applied in array order. Never mark a task completed while tests fail or the
   * work is partial: use failed, or keep it in_progress and add a task for the blocker in the same call.
   * Status flow is pending, in_progress, completed. failed is recoverable and deleted is a tombstone.
   * Standing work records one run per in_progress -> completed and returns to pending; completing it from
   * any other status is refused, so a retry never counts twice. Standing work cannot be a blocker.
   */
  upsert(tasks: TaskItem[], options?: TaskReconcileOptions): Promise<TaskWrite>;
  upsert(task: TaskItem, options?: TaskReconcileOptions): Promise<TaskWrite>;
  upsert(envelope: { items: TaskItem | TaskItem[] } & TaskReconcileOptions): Promise<TaskWrite>;
  // Writes below belong to the main agent; a subagent run can only read with snapshot, list, get and search.
  /** Tombstone one task. Refused while it has a running delegation. */
  delete(id: number | string): Promise<TaskWrite>;
  /**
   * Remove every task except standing work, which keeps its history. Refused while a delegation is running,
   * and while any task is pending, in_progress or failed unless force is true. Ids are never reused.
   */
  clear(options?: { force?: boolean }): Promise<TaskWrite>;
  /** Hand ready tasks to background subagents. Batch independent tasks in one call. */
  assign(assignments: TaskAssignment | TaskAssignment[]): Promise<TaskWrite>;
  /** Cancel a task's running delegation. */
  cancel(id: number | string): Promise<TaskWrite>;
  /** Record a check and schedule the next owner review without dispatching. */
  recordReview(input: OutcomeKey & { reviewBucket: string; followUpAt: string }): Promise<TaskOutcomeObligation>;
  /** Verify a returned result against evidence. Only final verification completes the task. */
  verify(input: OutcomeKey & { passed: boolean; evidenceRef: string }): Promise<TaskOutcomeObligation>;
  /** Retire a superseded obligation without dispatching a replacement. */
  reassign(input: OutcomeKey): Promise<TaskOutcomeObligation>;
  /** Withdraw an obligation without stopping a running delegate. */
  cancelObligation(input: OutcomeKey): Promise<TaskOutcomeObligation>;
};`;

const TASK_READ = { effect: 'read', forkReadonly: true } as const;
const TASK_WRITE = { caller: 'main', effect: 'session' } as const;

/** Reads are child-visible; writes stay with the main agent (mirrors the run.caller guard). */
export const TASK_ACCESS: NonNullable<PoCodemodeNamespace['access']> = {
  caller: 'any',
  childScope: 'session-only',
  effect: 'read',
  members: {
    snapshot: TASK_READ,
    get: TASK_READ,
    active: TASK_READ,
    search: TASK_READ,
    reviewStanding: TASK_READ,
    list: TASK_READ,
    upsert: TASK_WRITE,
    delete: TASK_WRITE,
    clear: TASK_WRITE,
    assign: TASK_WRITE,
    cancel: TASK_WRITE,
    recordReview: TASK_WRITE,
    verify: TASK_WRITE,
    reassign: TASK_WRITE,
    cancelObligation: TASK_WRITE,
  },
};

/** The owning session's task graph: `snapshot` reads without locking, writes go through the same store as the `task` tool. */
export function createTaskNamespace(options: TaskNamespaceOptions): PoCodemodeNamespace {
  return {
    name: 'tasks',
    safeParseArgs(member, args) {
      if (member !== 'get') return { success: true, args };
      const input = args[0];
      const wrapped =
        input !== null &&
        typeof input === 'object' &&
        !Array.isArray(input) &&
        Object.keys(input).length === 1 &&
        Object.hasOwn(input, 'id');
      const id = wrapped ? (input as { id: unknown }).id : input;
      const number = taskId(id);
      if (args.length !== 1 || typeof number !== 'number' || !Number.isSafeInteger(number) || number < 1)
        return { success: false, hint: 'Pass one positive task ID, e.g. tasks.get(3). Use tasks.list() to find IDs.' };
      return wrapped
        ? { success: true, args: [id], warnings: ['unwrapped { id }. Use tasks.get(id).'] }
        : { success: true, args };
    },
    errorCodes: TASK_ERROR_CODES,
    guide: 'codemode-how-to-task',
    portable: true,
    access: TASK_ACCESS,
    // Only the routine completion hook submits a request, after two evidence rejections.
    approval: {
      upsert: {
        requirement: 'human',
        environmentIndependent: true,
        applies: () => false,
        resolve: () => {
          throw new Error('Only routine review can request a completion override.');
        },
        describe: () => {
          throw new Error('Completion approval requires reviewed evidence.');
        },
      },
    },
    summary:
      'The session task graph: tasks.list() pages open work in frontier order, tasks.active() across dates, tasks.search() by local day, tasks.get(id) for details, tasks.reviewStanding() for routine reconciliation, tasks.snapshot() reads it, tasks.upsert/delete/clear change it, tasks.assign/cancel hand tasks to background subagents. Owners use tasks.recordReview/verify/reassign/cancelObligation to follow up on outcomes.',
    declarations: DECLARATIONS,
    bind(run) {
      const signal = options.signal ? AbortSignal.any([run.signal, options.signal]) : run.signal;
      if (run.sessionId !== options.sessionId) throw new Error('Tasks namespace belongs to another session.');
      let disposed = false;
      run.onDispose(() => {
        disposed = true;
      });
      const assertAvailable = (): void => {
        run.signal.throwIfAborted();
        if (options.signal?.aborted) throw new Error('Task session is unavailable.');
        if (disposed) throw new Error('Tasks namespace run is disposed.');
        options.assertAvailable();
      };
      const isForkReadonly = (run.caller as string) === 'fork-readonly';
      const forkActivePages = isForkReadonly ? new ActivePages() : undefined;
      const members: Record<string, unknown> = Object.create(null);
      members.snapshot = async (): Promise<TaskDocument> => {
        assertAvailable();
        const document = await options.store.readFresh();
        assertAvailable();
        return JSON.parse(JSON.stringify(document)) as TaskDocument;
      };
      const read = async (action: 'reviewStanding' | 'active' | 'list' | 'search' | 'get', input: unknown) => {
        assertAvailable();
        if (!input || typeof input !== 'object' || Array.isArray(input))
          throw new TaskError({ code: 'invalid_input', message: 'Expected a task filter object.' });
        const result = await runTaskAction(
          options.store,
          options.manager,
          options.maxTasks,
          { ...input, action },
          signal,
          undefined,
          options.timeZone,
          run.caller,
          options.profileKey,
          forkActivePages,
        );
        assertAvailable();
        if (result.isError)
          throw taskFailure(
            result.details,
            result.content.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('\n'),
          );
        return JSON.parse(JSON.stringify(result.details));
      };
      members.reviewStanding = (filter: unknown = {}) => read('reviewStanding', filter);
      members.active = (filter: unknown = {}) => read('active', filter);
      members.search = (filter: unknown = {}) => read('search', filter);
      members.get = async (id: unknown) => (await read('get', { id: taskId(id) })).tasks[0];
      members.list = (filter: unknown = {}) => read('list', filter);
      if (isForkReadonly) return members;
      const assertOwner = () => {
        assertAvailable();
        // Fail closed: a subagent, or a run that cannot say who it is, never changes the parent's tasks.
        if (run.caller !== 'main' || options.manager?.isChildSession)
          throw new TaskError({ code: 'write_forbidden', message: MSG_MAIN_AGENT_ONLY });
      };
      const write = async (params: Record<string, unknown>) => {
        assertOwner();
        const started = Date.now();
        const result = await runTaskAction(
          options.store,
          options.manager,
          options.maxTasks,
          params,
          signal,
          undefined,
          options.timeZone,
          run.caller,
          options.profileKey,
        );
        assertAvailable();
        const message = result.content.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('\n');
        const details = result.details as
          | { upsert?: { applied: number[]; failed: number }; assignment?: { assigned: number[]; failed: number } }
          | undefined;
        const upsert = details?.upsert;
        const failure = result.isError ? message : undefined;
        // The `task` tool's card draws the call, from the same args and result the tool would have had.
        run.record?.({
          name: `tasks.${String(params.action)}`,
          tool: 'task',
          args: result.isError ? { action: params.action } : cardParams(params),
          ok: failure === undefined,
          ms: Date.now() - started,
          ...(failure === undefined ? {} : { error: failure }),
          result: { content: result.content, details: result.details },
        });
        if (failure !== undefined) throw taskFailure(result.details, failure);
        // Capture this revision, not a later snapshot. Only callers explicitly reading
        // .document pay to detach the legacy full graph. A serialized receipt stays small.
        const snapshot = options.store.snapshot;
        let detached: TaskDocument | undefined;
        const receipt = {
          message,
          rev: snapshot.rev,
          ...(upsert ? { applied: upsert.applied, failed: upsert.failed } : {}),
          ...(details?.assignment ? { assignment: details.assignment } : {}),
        };
        return Object.defineProperty(receipt, 'document', {
          get: () => (detached ??= JSON.parse(JSON.stringify(snapshot)) as TaskDocument),
        });
      };
      // Agents often pass one entry, an array with optional `{ reconcile }`, or `{ items, reconcile }`.
      members.upsert = (tasksOrEnvelope: unknown, upsertOptions?: { reconcile?: unknown }) => {
        if (run.approvedCall) {
          assertAvailable();
          const { id, evidence, note, digest } = tasksOrEnvelope as {
            id: number;
            evidence: string[];
            note?: string;
            digest: string;
          };
          if (run.caller !== 'main' || !digest) throw new Error('Invalid completion approval.');
          return reducerAction(
            options.store,
            'upsert',
            { tasks: [{ id, status: 'completed', evidence, note }] },
            options.maxTasks,
            options.timeZone,
            options.profileKey,
            signal,
            digest,
          ).then((result) => {
            if (result.isError)
              throw new Error(result.content.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('\n'));
            return { completed: id };
          });
        }
        if (
          tasksOrEnvelope !== null &&
          typeof tasksOrEnvelope === 'object' &&
          !Array.isArray(tasksOrEnvelope) &&
          'items' in tasksOrEnvelope
        ) {
          const envelope = tasksOrEnvelope as { items: unknown; reconcile?: unknown };
          return write({
            action: 'upsert',
            tasks: entriesWithIds(envelope.items),
            ...(envelope.reconcile !== undefined ? { reconcile: envelope.reconcile } : {}),
          });
        }
        return write({
          action: 'upsert',
          tasks: entriesWithIds(tasksOrEnvelope),
          ...(upsertOptions?.reconcile !== undefined ? { reconcile: upsertOptions.reconcile } : {}),
        });
      };
      members.delete = (id: unknown) => write({ action: 'delete', id: taskId(id) });
      members.clear = (options?: { force?: boolean }) =>
        write({ action: 'clear', ...(options?.force === true ? { force: true } : {}) });
      members.assign = (assignments: unknown) => write({ action: 'assign', assignments: entriesWithIds(assignments) });
      members.cancel = (id: unknown) => write({ action: 'cancel', id: taskId(id) });
      const outcomes = createTaskObligationService(options.store, () => {
        assertOwner();
        return true;
      });
      members.recordReview = outcomes.recordReview.bind(outcomes);
      members.verify = outcomes.verify.bind(outcomes);
      members.reassign = outcomes.reassign.bind(outcomes);
      members.cancelObligation = outcomes.cancel.bind(outcomes);
      return members;
    },
  };
}

/** `'3'` becomes `3`, as the `task` tool's argument coercion does; anything else is left for validation to reject. */
function taskId(value: unknown): unknown {
  return typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
}

/** One entry becomes a list, and each entry's id goes through `taskId`. The caller's objects are not changed. */
function entriesWithIds(value: unknown): unknown {
  const entries = value !== null && typeof value === 'object' && !Array.isArray(value) ? [value] : value;
  if (!Array.isArray(entries)) return entries;
  return entries.map((entry: unknown) =>
    entry !== null && typeof entry === 'object' && 'id' in entry ? { ...entry, id: taskId(entry.id) } : entry,
  );
}
