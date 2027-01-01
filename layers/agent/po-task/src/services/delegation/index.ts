import type { PoChildSessionService, PoStoredChildRun } from '@agimon-ai/po-core/childSession';
import type { EntryMetadata } from '@agimon-ai/po-core/headless';
import { formatMessage } from '@agimon-ai/po-core/locale';
import { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import type { PoServerScopeService } from '@agimon-ai/po-core/serverPlugin';
import {
  type DelegationAccepted as DelegationAcceptedPayload,
  PO_DELEGATION_ACCEPTED_EVENT,
  PO_DELEGATION_FINISHED_EVENT,
  PO_DELEGATION_STARTED_EVENT,
  PO_DELEGATION_UPDATED_EVENT,
  type PoDelegationService,
  type DelegationResult,
  type DelegationStarted as DelegationStartedPayload,
  type DelegationUpdate,
  type InlineAgent,
} from '@agimon-ai/po-session/delegation';
import { buildSubagentEntryMetadata } from '@agimon-ai/po-session/historyQuery';
import { Cache, Cause, Effect, Exit, Scope, Semaphore } from 'effect';

import { DEFAULT_RUN_TIMEOUT_MS } from '../../constants/task';
import { DelegationClaimError } from '../../dataTypes/delegationErrors';
import { isBlocked, isTaskListComplete } from '../../models/taskGraph';
import { MAX_BRIEF_FILES } from '../../types/delegation';
import { TASK_EVENT, type TaskEventName, type TaskFailureReporter } from '../../types/telemetry';
import { isTransitionValid } from '../invariants';
import { ERR_CANCEL_UNACKNOWLEDGED, reconcileOrphanedDelegations } from '../reconcile';
import { delegationOutcome, newObligation } from '../taskObligation';
import { MSG_ALL_COMPLETE_CLEAR } from '../taskResult';
import type { TaskStore } from '../taskStore';

export { MAX_BRIEF_FILES };
import { isDelegationActive, type Task, type TaskDelegation, type TaskDocument } from '../../models/task';
import { isStanding, recordTimeboxRun } from '../../models/timebox';

export const NOTIFY_CUSTOM_TYPE = 'po-task-notify';
export const BACKGROUND_WORK_PROVIDER = 'po-task';

const DEFAULT_STARTED_TIMEOUT_MS = 5000;
const DEFAULT_CANCEL_TIMEOUT_MS = 10_000;
const MAX_RUN_TIMEOUT_GRACE_MS = 60_000;
const MAX_STORED_OUTPUT = 4000;
/**
 * Cap on files rendered into a brief. Exported so the tool schema can state the
 * same number to the model rather than restating it and drifting.
 */
const MAX_BRIEF_NOTES = 1500;
const COMPLETED_STATE = 'completed';
const FAILED_STATE = 'failed';
const CANCELLED_STATE = 'cancelled';
const TIMED_OUT_STATUS = 'timed_out';
const DELETED_STATUS: Task['status'] = 'deleted';

// [locale key, English template] for the settlement headline. The headline is
// also the phone notification body, so the host can localize it by key.
const NOTICE_COMPLETED = ['task.notify.completed', 'Subagent {agent} completed task #{id}: {subject}'] as const;
const NOTICE_ROUTINE = [
  'task.notify.routine',
  'Subagent {agent} finished a run of standing task #{id}: {subject} (run recorded, back to pending)',
] as const;
const NOTICE_CANCELLED = [
  'task.notify.cancelled',
  'Subagent {agent} was cancelled on task #{id}: {subject} (returned to pending)',
] as const;
const NOTICE_TIMED_OUT = ['task.notify.timedOut', 'Subagent {agent} timed out on task #{id}: {subject}'] as const;
const NOTICE_FAILED = ['task.notify.failed', 'Subagent {agent} failed task #{id}: {subject}'] as const;
const NOTICE_UNSAVED = [
  'task.notify.unsaved',
  'Subagent {agent} finished task #{id} ({state}), but the task list could not be updated: {subject}',
] as const;

const TASK_ID_ATTRIBUTE = 'task.id';
const REQUEST_ID_ATTRIBUTE = 'delegation.request_id';
// `_name` suffix is load-bearing: the telemetry redactor drops string values
// whose key has no safe meaning, and a bare `delegation.agent` is dropped.
const AGENT_ATTRIBUTE = 'delegation.agent_name';
const PID_ATTRIBUTE = 'delegation.pid';
const SESSION_ID_ATTRIBUTE = 'session_id';
const CONTEXT_PRESENT_ATTRIBUTE = 'delegation.context_present';
const CONTEXT_FILE_COUNT_ATTRIBUTE = 'delegation.context_file_count';
const CONTEXT_NOTES_LENGTH_ATTRIBUTE = 'delegation.context_notes_length';
const BRIEF_LENGTH_ATTRIBUTE = 'delegation.brief_length';
const TOOL_COUNT_ATTRIBUTE = 'delegation.tool_count';
const DURATION_MS_ATTRIBUTE = 'delegation.duration_ms';
const OUTCOME_ATTRIBUTE = 'delegation.outcome';

type SettlementState = typeof COMPLETED_STATE | typeof FAILED_STATE | typeof CANCELLED_STATE;

export const ERR_NO_RUNTIME =
  'No subagent runtime responded. Delegation needs the subagents extension — relaunch po with agents enabled.';
export const ERR_CHILD_SESSION =
  'assign is only available in the main session. Update this task directly instead of re-delegating it.';
export { ERR_CANCEL_UNACKNOWLEDGED };

/** Live progress from a running subagent. Kept in memory: persisting per-tool
 * ticks would rewrite the store file every second for no durable benefit. */
export interface DelegationProgress {
  agent: string;
  currentTool?: string;
  toolCount?: number;
  tokens?: number;
  /** Latest child-runtime duration baseline, excluding assignment wait. */
  durationMs?: number;
  /** Wall-clock time at which durationMs was observed or rebased. */
  durationObservedAt?: number;
  /** Assign-time context-pack shape, carried so the completion event can be
   * grouped by it without joining back to the assignment event. */
  contextFileCount?: number;
  contextNotesLength?: number;
}

/** Phone-facing notice data: lets the host pick the level and localize the headline. */
export interface DelegationNotice {
  level: 'info' | 'warning';
  taskId: number;
  key: string;
  fallback: string;
  vars: Record<string, string>;
}

type RenderedNotice = Required<Parameters<DelegationNotifier>[0]>;

/**
 * The transcript copy of a task result: tagged `subagent:journal` beside the wake's canonical `subagent:result`, or
 * as the result itself when no wake will be admitted.
 */
export function taskMetadata(wake: EntryMetadata, primary: boolean): EntryMetadata {
  if (primary) return wake;
  const tags = (wake.tags ?? []).map((tag) => (tag === 'subagent:result' ? 'subagent:journal' : tag));
  return { ...wake, tags: [...new Set(tags)].sort() };
}

export type DelegationNotifier = (
  message: {
    customType: string;
    content: string;
    display: boolean;
    notice?: DelegationNotice;
    /** History metadata of the wake: the canonical subagent:result of the task's run. */
    metadata?: EntryMetadata;
  },
  options?: {
    triggerTurn?: boolean;
    deliverAs?: 'steer' | 'followUp' | 'nextTurn';
    transcriptQueued?: boolean;
    /** Stable admission key; the host dedupes repeated admissions with the same key. */
    requestId?: string;
  },
) => void | Promise<TaskDelegation['delivery']>;

export interface DelegationPlatform {
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly processId: number;
  readonly isProcessAlive?: (pid: number) => boolean;
  readonly createRequestId: () => string;
  readonly formatBriefPath: (entry: string, cwd: string) => string;
}

const settledLookup = Effect.fnUntraced(function* (children: PoChildSessionService) {
  const runs = yield* Effect.tryPromise({
    try: () => children.stored!(),
    catch: (cause) => new DelegationClaimError({ cause }),
  });
  const requests = runs.filter((run) => run.settled).map((run) => run.request);
  return (leg: TaskDelegation) => requests.some((request) => matchesLeg(request, leg));
});

/** Session-local coordination. A waiting claim stays durably pending until it can actually be delivered. */
export const makeDeliveryCoordination = (signal: () => AbortSignal) =>
  Effect.gen(function* () {
    const invocation = yield* PoInvocation;
    const claims = yield* Semaphore.make(1);
    const settled = yield* Cache.make({
      capacity: 1,
      timeToLive: 0,
      lookup: settledLookup,
    });
    return {
      async claim(send: () => Promise<void>) {
        const exit = await invocation.runExit(
          claims.withPermit(Effect.tryPromise({ try: send, catch: (cause) => new DelegationClaimError({ cause }) })),
          { signal: signal() },
        );
        if (Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause)) {
          const failure = Cause.squash(exit.cause);
          throw failure instanceof DelegationClaimError ? failure.cause : failure;
        }
      },
      async isSettled(children: PoChildSessionService, leg: TaskDelegation) {
        const exit = await invocation.runExit(
          Effect.gen(function* () {
            const overlapping = yield* Cache.has(settled, children);
            const matches = yield* Cache.get(settled, children);
            if (matches(leg)) return true;
            // The first reader may have started before this leg settled.
            return overlapping && (yield* Cache.get(settled, children))(leg);
          }),
          { signal: signal() },
        );
        if (Exit.isFailure(exit)) throw Cause.squash(exit.cause);
        return exit.value;
      },
    };
  });

export interface DelegationManagerOptions {
  store: TaskStore;
  cwd: string;
  platform: DelegationPlatform;
  notify?: DelegationNotifier;
  /** Kick the current writer after publication even if the claiming owner was replaced. */
  onTranscriptQueued?: () => void;
  delivery?: Effect.Success<ReturnType<typeof makeDeliveryCoordination>>;
  childSessions?: () => PoChildSessionService | undefined;
  getSessionId?: () => string | undefined;
  getConversationId?: () => string | undefined;
  /** Parent modes and Plan flavor now, captured on each delegation for tagging its result. */
  getPlanContext?: () => { readonly modes?: readonly string[]; readonly planFlavor?: string };
  /** False when the host cannot admit a wake, so the transcript copy carries the canonical result instead. */
  canWake?: () => boolean;
  onChange?: () => void;
  startedTimeoutMs?: number;
  /** How long a started run may go without reporting a result. */
  runTimeoutMs?: number;
  /** How long to wait for a cancelled run to report back before forcing it. */
  cancelTimeoutMs?: number;
  now?: () => string;
  nowMs?: () => number;
  /** Called when a completion notification could not be delivered. */
  onNotifyError: (error: unknown, taskId: number) => void;
  /** Where other swallowed delegation failures go. */
  report?: TaskFailureReporter;
}

export interface AssignOptions {
  agent?: string;
  inlineAgent?: InlineAgent;
  instructions?: string;
  /** Paths the parent already located, rendered into the brief so the child
   * skips rediscovering them. */
  relevantFiles?: string[];
  /** Facts the parent already established, rendered into the brief so the child
   * does not re-derive them. */
  priorFindings?: string;
  model?: string;
  context?: 'fresh' | 'fork';
  signal?: AbortSignal;
}

export interface DelegationOutcome {
  code?: 'task_not_found' | 'invalid_input';
  ok: boolean;
  message: string;
}

/** Result of the guarded store mutation that claims a task for delegation. */
interface AssignAttempt extends DelegationOutcome {
  task?: Task;
}

interface PendingTask {
  cancelling?: boolean;
  readonly taskId: number;
  readonly sessionId?: string;
}

/** A resumed child can reuse a run id. Only the matching delegation owns this leg. */
function matchesLeg(request: PoStoredChildRun['request'], delegation: TaskDelegation): boolean {
  if (request.meta?.leg !== undefined) return false;
  const task = request.meta?.teamTask;
  return (
    (!delegation.runId || request.runId === delegation.runId) &&
    !!task &&
    typeof task === 'object' &&
    'requestId' in task &&
    task.requestId === delegation.requestId
  );
}

function truncate(value: string | undefined, limit = MAX_STORED_OUTPUT): string | undefined {
  if (!value) return undefined;
  return value.length <= limit ? value : `${value.slice(0, limit)}\n… (truncated)`;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The assign-time context pack, normalized once for the brief and the telemetry. */
interface BriefContext {
  files: string[];
  notes?: string;
}

/** Normalize the parent context with host-owned path semantics. */
function briefContext(options: AssignOptions, cwd: string, platform: DelegationPlatform): BriefContext {
  const files = new Set<string>();
  for (const entry of options.relevantFiles ?? []) {
    if (files.size >= MAX_BRIEF_FILES) break;
    const normalized = platform.formatBriefPath(entry.trim(), cwd);
    if (normalized && normalized !== '.') files.add(normalized);
  }
  return { files: [...files], notes: truncate(options.priorFindings?.trim(), MAX_BRIEF_NOTES) };
}

/**
 * Build the brief handed to the subagent.
 *
 * Po Team owns the child tool surface and the parent owns the task record.
 * Keeping those responsibilities explicit prevents a child from attempting to
 * call a task tool that is not loaded in its runtime, while still giving it a
 * reliable path to ask the parent for a decision.
 *
 * The context pack is the parent's verified discovery handed over. The whole
 * block is omitted when nothing was supplied: this brief is the child's whole
 * starting context, so an empty section header is pure token cost.
 */
function buildBrief(task: Task, instructions: string | undefined, context: BriefContext): string {
  const sections = [`Task #${task.id}: ${task.subject}`];
  if (task.description) sections.push(task.description);
  if (instructions) sections.push(instructions);
  if (context.files.length > 0 || context.notes) {
    const contextLines = ['Parent context — consume before repository discovery:'];
    if (context.files.length > 0) {
      contextLines.push(`- Parent-verified files (read these first with direct reads): ${context.files.join(', ')}`);
    }
    if (context.notes) {
      contextLines.push(
        `- Established facts (do not re-derive unless direct evidence contradicts them): ${context.notes}`,
      );
    }
    contextLines.push(
      'This pack satisfies initial repository/context exploration. Do not begin with repository-wide listing, find, or grep. Expand only after consuming the pack and naming a concrete missing dependency or invalid path; search narrowly for that item and state why.',
    );
    sections.push(contextLines.join('\n'));
  }
  sections.push(
    'Coordination: work directly without changing the task record; ask main through intercom only for blockers or decisions; report changed files and verification when done.',
  );
  return sections.join('\n\n');
}

/**
 * Owns the lifecycle of tasks delegated to subagents.
 *
 * Delegation rides Team's injected scope service rather than spawning
 * processes directly, so po-task stays decoupled from the subagent runtime
 * and degrades to a clear error when that service is not loaded.
 *
 * Liveness rule: every entry in `pendingTasks` has a timer armed against it, so
 * a delegation always has a deadline no matter which phase it is in. Losing
 * that pairing is what previously left tasks running forever.
 */
export class DelegationManager {
  private readonly options: DelegationManagerOptions;
  private readonly progress = new Map<string, DelegationProgress>();
  private readonly pendingTasks = new Map<string, PendingTask>();
  private readonly settlingRequests = new Set<string>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly subscriptions: Array<() => void> = [];
  private generation = 0;
  private delivery: NonNullable<DelegationManagerOptions['delivery']>;
  private listening = false;
  private service: PoDelegationService | undefined;

  constructor(options: DelegationManagerOptions) {
    this.options = options;
    this.delivery = this.createDelivery();
  }

  private createDelivery() {
    if (this.options.delivery) return this.options.delivery;
    // Standalone adapters use the same claim semaphore and overlapping-read cache.
    const claims = Semaphore.makeUnsafe(1);
    const settled = Effect.runSync(Cache.make({ capacity: 1, timeToLive: 0, lookup: settledLookup }));
    const signal = new AbortController().signal;
    let readers = 0;
    return {
      async claim(send: () => Promise<void>) {
        const scope = Scope.makeUnsafe();
        try {
          await Effect.runPromise(Scope.provide(claims.takeScoped(1), scope), { signal });
          await send();
        } finally {
          Effect.runSync(Scope.close(scope, Exit.void));
        }
      },
      async isSettled(children: PoChildSessionService, leg: TaskDelegation) {
        const overlapping = readers++ > 0;
        try {
          const matches = await Effect.runPromise(Cache.get(settled, children), { signal });
          return (
            matches(leg) || (overlapping && (await Effect.runPromise(Cache.get(settled, children), { signal }))(leg))
          );
        } finally {
          readers--;
        }
      },
    };
  }

  setCwd(cwd: string): void {
    this.options.cwd = cwd;
  }

  private now(): string {
    return this.options.now?.() ?? new Date().toISOString();
  }

  private nowMs(): number {
    return this.options.nowMs?.() ?? Date.now();
  }

  private get runTimeoutMs(): number {
    return this.options.runTimeoutMs ?? DEFAULT_RUN_TIMEOUT_MS;
  }

  private report(event: TaskEventName, error: unknown, attributes?: Record<string, string | number | boolean>): void {
    this.options.report?.error(event, error, attributes);
  }

  /** True in a session that is itself a subagent child. */
  get isChildSession(): boolean {
    return Boolean(this.options.platform.environment.PI_SUBAGENT_CHILD);
  }

  /** Live progress for a task, for the overlay to render. */
  progressFor(task: Task): DelegationProgress | undefined {
    const requestId = task.delegation?.requestId;
    return requestId ? this.progress.get(requestId) : undefined;
  }

  /** Displayed runtime duration, rebased from the latest child observation. */
  static elapsedMs(progress: DelegationProgress, nowMs = Date.now()): number {
    const baseline = progress.durationMs ?? 0;
    const observedAt = progress.durationObservedAt ?? nowMs;
    return baseline + Math.max(0, nowMs - observedAt);
  }

  /** Rebind to the active Team service without stacking lifecycle listeners. */
  bind(ctx: Pick<PoServerScopeService, 'on'>, service: PoDelegationService): () => void {
    this.unbind();
    this.service = service;
    this.subscriptions.push(
      ctx.on(PO_DELEGATION_ACCEPTED_EVENT, (event) => {
        this.handleAccepted(event);
      }),
      ctx.on(PO_DELEGATION_STARTED_EVENT, (event) => {
        this.handleStarted(event);
      }),
      ctx.on(PO_DELEGATION_UPDATED_EVENT, (event) => {
        this.handleUpdate(event);
      }),
      ctx.on(PO_DELEGATION_FINISHED_EVENT, (event) => {
        void this.handleResponse(event).catch((error: unknown) => {
          this.report(TASK_EVENT.delegationResponseFailed, error, { [REQUEST_ID_ATTRIBUTE]: event.requestId });
        });
      }),
    );
    this.listening = true;
    const generation = this.generation;
    void this.recover(() => this.service === service && this.generation === generation, false).catch((error: unknown) =>
      this.report(TASK_EVENT.delegationResponseFailed, error),
    );
    return () => {
      if (this.service === service) this.unbind();
    };
  }

  /** Remove only the cross-package binding; task state and watchdogs remain live. */
  unbind(): void {
    for (const unsubscribe of this.subscriptions.splice(0)) unsubscribe();
    this.service = undefined;
  }

  /** Items still in flight, surfaced so auto-stop will not kill the harness. */
  listActiveWork(): Array<{ id: string; sessionId: string }> {
    return [...this.pendingTasks.entries()].flatMap(([requestId, pending]) =>
      pending.sessionId ? [{ id: `task-${pending.taskId}:${requestId}`, sessionId: pending.sessionId }] : [],
    );
  }

  /**
   * Return tasks nothing can finish to `pending`.
   *
   * The live request set is read inside the mutation so a delegation assigned
   * while the lock was contended is not mistaken for a leftover.
   */
  async reconcile(isCurrent: () => boolean = () => true): Promise<Task[]> {
    if (isCurrent()) this.listening = true;
    return this.recover(isCurrent, true);
  }

  private async recover(isCurrent: () => boolean, orphan: boolean): Promise<Task[]> {
    if (!isCurrent() || this.isChildSession) return [];
    const sessionId = this.options.getSessionId?.();
    const owns = (task: Task) => !task.delegation?.sessionId || !sessionId || task.delegation.sessionId === sessionId;
    const children = orphan ? this.options.childSessions?.() : undefined;
    // A failed registry read is not evidence that a run is gone. Still honor
    // positive matches from the other registry and the live Team service.
    let canOrphan = orphan && (!this.options.childSessions || !!children?.stored);
    const unavailable = () => {
      canOrphan = false;
      this.report(TASK_EVENT.delegationResponseFailed, new Error('Child registry unavailable'));
      return undefined;
    };
    const finished = await Promise.resolve()
      .then(() => children?.finished?.())
      .catch(unavailable);
    const stored = await Promise.resolve()
      .then(() => children?.stored?.())
      .catch(unavailable);
    let obligationChanged = false;
    const restored: Task[] = [];
    const recovered: Task[] = [];
    const { value, document: committed } = await this.options.store.mutate((document) => {
      if (!isCurrent()) return { value: [] as Task[] };
      const tasks = document.tasks.map((task) => {
        const delegation = task.delegation;
        if (!owns(task) || !delegation || !isDelegationActive(task) || this.settlingRequests.has(delegation.requestId))
          return task;
        const { requestId } = delegation;
        let known: ReturnType<NonNullable<PoDelegationService['lookup']>>;
        try {
          known = this.service?.lookup?.(requestId);
        } catch {
          unavailable();
        }
        if (known?.requestId !== requestId) known = undefined;
        const child = finished?.find((run) => matchesLeg(run.request, delegation));
        if (!known && child?.state)
          known = {
            requestId,
            runId: child.request.runId,
            status: child.state === 'stopped' ? 'cancelled' : child.state,
            output: child.summary,
          };
        if (!known || known.requestId !== requestId) {
          const live = stored?.find((run) => matchesLeg(run.request, delegation));
          if (this.pendingTasks.has(requestId)) {
            if (!live) return task;
            // A registry write may have won the race with the admission callback.
            const admitted = delegationOutcome(task, requestId, 'admitted', this.now());
            obligationChanged ||= admitted !== task;
            return admitted;
          }
          // Team can accept before a child is stored. A replacement in this same
          // session must watch that claim, not free it for a second dispatch.
          const handoff =
            orphan &&
            this.options.childSessions &&
            sessionId &&
            delegation.sessionId === sessionId &&
            delegation.pid === this.options.platform.processId &&
            (delegation.state === 'requested' || !canOrphan);
          if (
            !live &&
            task.outcomeObligations?.some((o) => o.dispatchKey === requestId && o.state === 'pending_dispatch')
          ) {
            const uncertain = delegationOutcome(task, requestId, 'uncertain', this.now());
            if (handoff) restored.push(uncertain);
            obligationChanged ||= uncertain !== task;
            return uncertain;
          }
          if (!live && !handoff) return task;
          const tracking = live
            ? {
                ...delegationOutcome(task, requestId, 'admitted', this.now()),
                delegation: { ...delegation, runId: live.request.runId, pid: this.options.platform.processId },
              }
            : task;
          restored.push(tracking);
          return tracking;
        }
        const { state, result } = this.response(known);
        const updated = this.settledTask(task, { ...delegation, runId: known.runId }, state, result, this.now());
        recovered.push(updated);
        return updated;
      });
      const next = { ...document, tasks };
      const result = canOrphan
        ? reconcileOrphanedDelegations(next, this.now(), this.options.platform.isProcessAlive, {
            pid: this.options.platform.processId,
            liveRequestIds: new Set([
              ...this.pendingTasks.keys(),
              ...restored.map((task) => task.delegation!.requestId),
            ]),
            sessionId,
          })
        : { document: next, orphaned: [] };
      if (!obligationChanged && !restored.length && !recovered.length && !result.orphaned.length)
        return { value: [] as Task[] };
      return { document: result.document, value: result.orphaned };
    });
    if (!isCurrent()) return [];
    for (const task of restored) {
      const { requestId } = task.delegation!;
      this.pendingTasks.set(requestId, { taskId: task.id, sessionId });
      if (task.delegation?.cancelRequested) this.armCancelTimeout(requestId);
      else this.armRunTimeout(requestId);
    }
    try {
      for (const task of recovered) {
        this.clearTimer(task.delegation!.requestId);
        this.markReported(task.delegation!);
      }
      for (const task of committed.tasks) {
        // A previous host may have committed the result but died before marking its child reported.
        if (
          owns(task) &&
          task.delegation?.delivery &&
          !recovered.includes(task) &&
          stored?.some((run) => run.settled && matchesLeg(run.request, task.delegation!))
        )
          this.markReported(task.delegation);
        if (
          owns(task) &&
          task.delegation?.delivery === 'pending' &&
          !this.settlingRequests.has(task.delegation.requestId)
        )
          await this.deliver(task, isCurrent);
      }
    } finally {
      for (const task of recovered) {
        this.pendingTasks.delete(task.delegation!.requestId);
        this.progress.delete(task.delegation!.requestId);
      }
    }
    if (!isCurrent()) return [];
    for (const task of value) {
      this.options.report?.warn(TASK_EVENT.delegationOrphaned, new Error(task.delegation?.result?.error ?? ''), {
        [TASK_ID_ATTRIBUTE]: task.id,
        ...(task.delegation?.agent ? { [AGENT_ATTRIBUTE]: task.delegation.agent } : {}),
        ...(task.delegation?.pid === undefined ? {} : { [PID_ATTRIBUTE]: task.delegation.pid }),
      });
    }

    if (value.length > 0 || recovered.length > 0 || restored.length > 0) this.options.onChange?.();
    return value;
  }

  async assign(taskId: number, options: AssignOptions): Promise<DelegationOutcome> {
    const agent = options.agent?.trim();
    if (!agent) return { ok: false, message: 'agent required for assign' };
    if (this.isChildSession) return { ok: false, message: ERR_CHILD_SESSION };
    if (options.signal?.aborted) return { ok: false, message: 'delegation cancelled before it started' };

    const requestId = this.options.platform.createRequestId();
    const startedAt = this.now();
    const sessionId = this.options.getSessionId?.();
    const context = briefContext(options, this.options.cwd, this.options.platform);

    const { value: outcome } = await this.options.store.mutate<AssignAttempt>((current, corrupt) => {
      if (corrupt) throw corrupt;
      const index = current.tasks.findIndex((task) => task.id === taskId);
      if (index === -1) return { value: { ok: false, message: `#${taskId} not found` } };

      const task = current.tasks[index];
      if (task.status === DELETED_STATUS) return { value: { ok: false, message: `#${taskId} is deleted` } };
      if (task.status === COMPLETED_STATE) {
        return { value: { ok: false, message: `#${taskId} is already completed` } };
      }
      if (isDelegationActive(task)) {
        return { value: { ok: false, message: `#${taskId} is already delegated to ${task.delegation?.agent}` } };
      }
      if (isBlocked(current.tasks, task)) {
        const blockers = (task.blockedBy ?? []).map((id) => `#${id}`).join(', ');
        return { value: { ok: false, message: `#${taskId} is blocked by ${blockers}` } };
      }

      if (current.tasks.some((t) => t.outcomeObligations?.some((o) => o.dispatchKey === requestId)))
        return { value: { ok: false, message: 'Dispatch key already bound.' } };
      const delegation: TaskDelegation = {
        requestId,
        agent,
        state: 'requested',
        pid: this.options.platform.processId,
        startedAt,
        ...(sessionId ? { sessionId } : {}),
        ...(options.model ? { model: options.model } : {}),
        ...this.planOrigin(),
      };

      const tasks = [...current.tasks];
      tasks[index] = {
        ...task,
        owner: agent,
        updatedAt: startedAt,
        delegation,
        ...(!isStanding(task)
          ? {
              outcomeObligations: [
                ...(task.outcomeObligations ?? []),
                newObligation(
                  {
                    taskId,
                    dispatchKey: requestId,
                    kind: 'subagent',
                    expectedOutcome: options.instructions?.trim() || task.subject,
                    followUpAt: new Date(Date.parse(startedAt) + this.runTimeoutMs).toISOString(),
                  },
                  startedAt,
                ),
              ],
            }
          : {}),
      };
      return {
        document: { ...current, tasks },
        value: { ok: true, message: '', task: tasks[index] },
      };
    });

    if (!outcome.ok || !outcome.task) return { ok: false, message: outcome.message };

    const contextNotesLength = context.notes?.length ?? 0;
    this.pendingTasks.set(requestId, { taskId, sessionId });
    this.progress.set(requestId, { agent, contextFileCount: context.files.length, contextNotesLength });
    this.armStartedTimeout(requestId);
    this.options.onChange?.();
    const request = {
      requestId,
      taskId,
      agent,
      ...(options.inlineAgent ? { inlineAgent: options.inlineAgent } : {}),
      prompt: buildBrief(outcome.task, options.instructions, context),
      ...(options.context ? { context: options.context } : {}),
      cwd: this.options.cwd,
      artifacts: true,
      timeoutMs: this.runTimeoutMs,
      runMode: 'detached' as const,
      teamTask: { id: String(outcome.task.id), subject: outcome.task.subject },
      ...(options.model ? { model: options.model } : {}),
    };

    try {
      const service = this.service;
      if (!service) throw new Error(ERR_NO_RUNTIME);
      void service.request(request).catch((error: unknown) => {
        this.report(TASK_EVENT.delegationRequestFailed, error, {
          [TASK_ID_ATTRIBUTE]: taskId,
          [REQUEST_ID_ATTRIBUTE]: requestId,
          [AGENT_ATTRIBUTE]: agent,
        });
        this.settleDetached(requestId, FAILED_STATE, {
          status: FAILED_STATE,
          error: `Delegation request failed: ${messageOf(error)}`,
        });
      });
    } catch (error) {
      this.report(TASK_EVENT.delegationRequestFailed, error, {
        [TASK_ID_ATTRIBUTE]: taskId,
        [REQUEST_ID_ATTRIBUTE]: requestId,
        [AGENT_ATTRIBUTE]: agent,
      });
      const detail = messageOf(error);
      await this.settle(requestId, FAILED_STATE, {
        status: FAILED_STATE,
        error: `Delegation request failed: ${detail}`,
      });
      return { ok: false, message: `Could not dispatch #${taskId} to ${agent}: ${detail}` };
    }

    // Recorded only after the service accepted the request call, so it means a
    // brief actually entered Team's state machine rather than merely being assembled.
    this.options.report?.event(TASK_EVENT.delegationAssigned, {
      [TASK_ID_ATTRIBUTE]: taskId,
      [REQUEST_ID_ATTRIBUTE]: requestId,
      [AGENT_ATTRIBUTE]: agent,
      [CONTEXT_PRESENT_ATTRIBUTE]: context.files.length > 0 || contextNotesLength > 0,
      [CONTEXT_FILE_COUNT_ATTRIBUTE]: context.files.length,
      [CONTEXT_NOTES_LENGTH_ATTRIBUTE]: contextNotesLength,
      [BRIEF_LENGTH_ATTRIBUTE]: request.prompt.length,
    });

    return {
      ok: true,
      message: `Delegated #${taskId} to ${agent} in the background. It runs independently of this turn and will notify you when it finishes. Continue non-overlapping work, or end your turn.`,
    };
  }

  async cancel(taskId: number): Promise<DelegationOutcome> {
    const document = await this.options.store.readFresh();
    const task = document.tasks.find((candidate) => candidate.id === taskId);
    if (!task) return { ok: false, code: 'task_not_found', message: `#${taskId} not found` };
    if (!task.delegation || !isDelegationActive(task)) {
      return { ok: false, code: 'invalid_input', message: `#${taskId} has no running delegation` };
    }

    const { requestId } = task.delegation;
    // Without the runtime nobody receives the request; saying "cancelling" would be false.
    if (!this.service) {
      return { ok: false, message: `Cannot cancel #${taskId}: ${ERR_NO_RUNTIME}` };
    }
    // Persist intent before asking Team. An interrupted stop is not proof that the child exited.
    const { value } = await this.options.store.mutate((document) =>
      this.patchDelegation(document, requestId, (current, delegation) => ({
        ...current,
        delegation: { ...delegation, cancelRequested: true },
      })),
    );
    if (!value) return { ok: false, code: 'invalid_input', message: 'Delegation already settled' };
    this.armCancelTimeout(requestId);
    const service = this.service;
    const response = service?.cancel({ requestId });
    const known = response?.status === 'settled' ? response.result : service?.lookup?.(requestId);
    if (known) {
      await this.handleResponse(known);
      return { ok: true, message: 'Already settled: ' + known.status + ' Run: ' + known.runId };
    }
    if (!service || response?.status === 'unknown')
      return { ok: false, message: ERR_CANCEL_UNACKNOWLEDGED + ' Run: ' + (task.delegation.runId ?? requestId) };
    return { ok: true, message: `Cancelling delegation for #${taskId} (${task.delegation.agent})` };
  }

  /** Settle without awaiting, reporting rather than dropping a failure. */
  private settleDetached(
    requestId: string,
    state: SettlementState,
    result: TaskDelegation['result'],
    event: TaskEventName = TASK_EVENT.delegationSettleFailed,
  ): void {
    void this.settle(requestId, state, result).catch((error: unknown) => {
      this.report(event, error, { [REQUEST_ID_ATTRIBUTE]: requestId });
    });
  }

  /**
   * Fail a delegation that nobody acknowledged.
   *
   * Provider loss or a stalled Team runtime can still leave a dispatched
   * request silent. Without this acknowledgement deadline the task would sit
   * in `requested` forever.
   */
  private armStartedTimeout(requestId: string): void {
    this.armTimer(requestId, this.options.startedTimeoutMs ?? DEFAULT_STARTED_TIMEOUT_MS, () => {
      if (!this.reconcileResult(requestId))
        this.settleDetached(requestId, FAILED_STATE, { status: FAILED_STATE, error: ERR_NO_RUNTIME });
    });
  }

  /**
   * Bound a run that already started.
   *
   * The request carries the same budget, so in the normal case the runtime ends
   * the run itself and reports a richer result. The grace period biases toward
   * that answer; this timer only covers a runtime that goes silent, which is
   * precisely the case where no response event will ever arrive.
   */
  private armRunTimeout(requestId: string): void {
    if (this.pendingTasks.get(requestId)?.cancelling || this.settlingRequests.has(requestId)) return;
    const grace = Math.min(MAX_RUN_TIMEOUT_GRACE_MS, this.runTimeoutMs);
    this.armTimer(requestId, this.runTimeoutMs + grace, () => {
      // settle() emits the timed-out warn, so this path does not warn twice.
      const error = new Error(`Delegation produced no result within ${this.runTimeoutMs}ms`);
      const response = this.service?.cancel({ requestId, reason: error.message });
      if (this.reconcileResult(requestId, response?.status === 'settled' ? response.result : undefined)) return;
      if (response?.status === 'accepted') this.armCancelTimeout(requestId);
      else
        this.settleDetached(requestId, FAILED_STATE, {
          status: TIMED_OUT_STATUS,
          error: error.message + '. ' + ERR_CANCEL_UNACKNOWLEDGED,
        });
    });
  }

  /**
   * Guarantee a cancel reaches a terminal state.
   *
   * Calling the service is a request, not an outcome: a runtime that has
   * already forgotten the request answers nothing at all. The window still
   * favours a real response, which carries the run's partial output.
   */
  private armCancelTimeout(requestId: string): void {
    const pending = this.pendingTasks.get(requestId);
    if (!pending || pending.cancelling || this.settlingRequests.has(requestId)) return;
    pending.cancelling = true;
    this.armTimer(requestId, this.options.cancelTimeoutMs ?? DEFAULT_CANCEL_TIMEOUT_MS, () => {
      if (this.reconcileResult(requestId)) return;
      this.settleDetached(requestId, FAILED_STATE, {
        status: FAILED_STATE,
        error: ERR_CANCEL_UNACKNOWLEDGED,
      });
    });
  }

  private reconcileResult(requestId: string, result = this.service?.lookup?.(requestId)): boolean {
    if (!result || result.requestId !== requestId) return false;
    void this.handleResponse(result).catch((error: unknown) => this.report(TASK_EVENT.delegationResponseFailed, error));
    return true;
  }

  private armTimer(requestId: string, delayMs: number, onFire: () => void): void {
    this.clearTimer(requestId);
    const timer = setTimeout(onFire, delayMs);
    timer.unref?.();
    this.timers.set(requestId, timer);
  }

  private clearTimer(requestId: string): void {
    const timer = this.timers.get(requestId);
    if (timer) clearTimeout(timer);
    this.timers.delete(requestId);
  }

  /** Runtime acknowledgement moves the request off the short extension-presence watchdog while launch is in flight. */
  private handleAccepted(event: DelegationAcceptedPayload): void {
    if (!this.pendingTasks.has(event.requestId)) return;
    this.armRunTimeout(event.requestId);
    void this.options.store
      .mutate((document) =>
        this.patchDelegation(document, event.requestId, (task) =>
          delegationOutcome(task, event.requestId, 'admitted', this.now()),
        ),
      )
      .catch((error: unknown) =>
        this.report(TASK_EVENT.delegationStartFailed, error, { [REQUEST_ID_ATTRIBUTE]: event.requestId }),
      );
  }

  private handleStarted(event: DelegationStartedPayload): void {
    const { runId } = event;
    const taskId = this.pendingTasks.get(event.requestId)?.taskId;
    if (taskId === undefined) return;
    this.armRunTimeout(event.requestId);
    const existing = this.progress.get(event.requestId);
    if (existing) {
      this.progress.set(event.requestId, {
        ...existing,
        durationMs: existing.durationMs ?? 0,
        durationObservedAt: existing.durationObservedAt ?? this.nowMs(),
      });
    }

    void this.options.store
      .mutate((document) =>
        this.patchDelegation(document, event.requestId, (task, delegation) => ({
          ...delegationOutcome(task, event.requestId, 'admitted', this.now()),
          status: task.status === COMPLETED_STATE ? task.status : 'in_progress',
          delegation: {
            ...delegation,
            state: 'running',
            startedAt: delegation.startedAt ?? this.now(),
            ...(runId ? { runId } : {}),
            ...(event.identity ? { identity: event.identity } : {}),
          },
        })),
      )
      .then(() => this.options.onChange?.())
      .catch((error: unknown) => {
        this.report(TASK_EVENT.delegationStartFailed, error, {
          [TASK_ID_ATTRIBUTE]: taskId,
          [REQUEST_ID_ATTRIBUTE]: event.requestId,
        });
      });
  }

  private handleUpdate(event: DelegationUpdate): void {
    const existing = this.progress.get(event.requestId);
    if (!existing) return;

    const observedAt = this.nowMs();
    const currentElapsed = DelegationManager.elapsedMs(existing, observedAt);
    const hasDuration = event.durationMs !== undefined;
    this.progress.set(event.requestId, {
      // Spread, not field-by-field: anything carried on progress that this
      // event does not report (the assign-time context shape) must survive the
      // first update, or the completion event reports it as absent.
      ...existing,
      currentTool: event.currentTool ?? existing.currentTool,
      toolCount:
        event.toolCount === undefined ? existing.toolCount : Math.max(existing.toolCount ?? 0, event.toolCount),
      tokens: event.tokens === undefined ? existing.tokens : Math.max(existing.tokens ?? 0, event.tokens),
      durationMs: hasDuration ? Math.max(currentElapsed, event.durationMs!) : existing.durationMs,
      durationObservedAt: hasDuration ? observedAt : existing.durationObservedAt,
    });
    this.options.onChange?.();
  }

  private response(event: DelegationResult): { state: SettlementState; result: TaskDelegation['result'] } {
    const succeeded = event.status === COMPLETED_STATE && !event.error;
    const state = succeeded ? COMPLETED_STATE : event.status === CANCELLED_STATE ? CANCELLED_STATE : FAILED_STATE;
    const result: TaskDelegation['result'] = {
      status: event.status,
      error: event.error,
      output: truncate(event.output),
      outputPath: event.outputPath,
      sessionFile: event.sessionFile,
      durationMs: event.durationMs,
      toolCount: event.toolCount,
    };
    return { state, result };
  }

  private async handleResponse(event: DelegationResult): Promise<void> {
    const { state, result } = this.response(event);
    if (this.pendingTasks.has(event.requestId)) {
      await this.settle(event.requestId, state, result, event.runId);
      return;
    }
    // A restored child can finish before reconciliation adopts it. After reset
    // keep that same result pending for the next live session instead.
    const endedAt = this.now();
    const { value } = await this.options.store.mutate((document) =>
      this.patchDelegation(document, event.requestId, (current, delegation) =>
        (
          delegation.sessionId
            ? delegation.sessionId === this.options.getSessionId?.()
            : delegation.pid === this.options.platform.processId
        )
          ? this.settledTask(current, { ...delegation, runId: event.runId }, state, result, endedAt)
          : current,
      ),
    );
    if (value) {
      this.markReported(value.delegation!);
      if (this.listening) {
        const generation = this.generation;
        await this.deliver(value, () => this.listening && this.generation === generation);
      }
      this.options.onChange?.();
    }
  }

  /**
   * The task after its delegation reached `state`.
   *
   * A cancelled run returns the task to `pending` (the work is still wanted,
   * just not by that agent); a failure marks it `failed` so it stays visible
   * rather than silently rejoining the backlog. A move the status graph forbids
   * keeps the current status, so a task deleted or completed meanwhile stays so.
   */
  private settledTask(
    current: Task,
    delegation: TaskDelegation,
    state: SettlementState,
    result: TaskDelegation['result'],
    endedAt: string,
  ): Task {
    const standingRun = state === COMPLETED_STATE && isStanding(current);
    const target: Task['status'] =
      state === COMPLETED_STATE && !standingRun ? 'in_progress' : state === FAILED_STATE ? FAILED_STATE : 'pending';
    const status = isTransitionValid(current.status, target) ? target : current.status;
    const settled: Task = {
      ...delegationOutcome(
        current,
        delegation.requestId,
        state === COMPLETED_STATE ? 'returned' : state === CANCELLED_STATE ? 'cancelled' : 'blocked',
        endedAt,
      ),
      status,
      updatedAt: endedAt,
      delegation: { ...delegation, state, endedAt, delivery: 'pending', ...(result ? { result } : {}) },
    };
    if (standingRun && current.binding) {
      return { ...settled, status: 'in_progress', startedAt: delegation.startedAt ?? current.startedAt };
    }
    // patchDelegation only patches a still-active request, so a duplicate
    // settlement cannot record a second run.
    return standingRun && status === 'pending'
      ? {
          ...settled,
          runs: recordTimeboxRun(current, endedAt, { startedAt: delegation.startedAt ?? current.startedAt }),
        }
      : settled;
  }

  /**
   * Apply the terminal state of a delegation and tell the model about it.
   *
   * The request is claimed in `settlingRequests` while it remains published as
   * active work. It is removed only after the terminal state and model notification
   * have been handed off, so an auto-stop observer cannot end the session between
   * receiving the result and delivering it to the model.
   */
  private async settle(
    requestId: string,
    state: SettlementState,
    result: TaskDelegation['result'],
    runId?: string,
  ): Promise<void> {
    const pending = this.pendingTasks.get(requestId);
    if (!pending || this.settlingRequests.has(requestId)) return;
    this.settlingRequests.add(requestId);
    this.clearTimer(requestId);
    const { taskId } = pending;
    const progress = this.progress.get(requestId);

    try {
      const endedAt = this.now();
      let task: Task | undefined;
      let commitError: string | undefined;
      try {
        const { value } = await this.options.store.mutate((document) =>
          this.patchDelegation(document, requestId, (current, delegation) =>
            this.settledTask(current, runId ? { ...delegation, runId } : delegation, state, result, endedAt),
          ),
        );
        task = value;
        if (!task) return;
      } catch (error) {
        commitError = messageOf(error);
        this.report(TASK_EVENT.delegationSettleFailed, error, {
          [TASK_ID_ATTRIBUTE]: taskId,
          [REQUEST_ID_ATTRIBUTE]: requestId,
        });
      }

      const agent = task?.delegation?.agent ?? progress?.agent ?? 'subagent';
      const subject = task?.subject ?? `#${taskId}`;

      // Repeats the assign-time context shape so the cost question ("did packs
      // reduce child tool calls?") is one grouping rather than a self-join.
      // A run that never started reports neither metric, keeping the medians clean.
      this.options.report?.event(TASK_EVENT.delegationCompleted, {
        [TASK_ID_ATTRIBUTE]: taskId,
        [REQUEST_ID_ATTRIBUTE]: requestId,
        [AGENT_ATTRIBUTE]: agent,
        [OUTCOME_ATTRIBUTE]: state,
        [CONTEXT_PRESENT_ATTRIBUTE]: (progress?.contextFileCount ?? 0) > 0 || (progress?.contextNotesLength ?? 0) > 0,
        [CONTEXT_FILE_COUNT_ATTRIBUTE]: progress?.contextFileCount ?? 0,
        [CONTEXT_NOTES_LENGTH_ATTRIBUTE]: progress?.contextNotesLength ?? 0,
        ...(result?.toolCount === undefined ? {} : { [TOOL_COUNT_ATTRIBUTE]: result.toolCount }),
        ...(result?.durationMs === undefined ? {} : { [DURATION_MS_ATTRIBUTE]: result.durationMs }),
      });
      // One warn per failed or timed-out run, so agentIssues finds it; a cancel is a choice, not a failure.
      if (state === FAILED_STATE) {
        const timedOut = result?.status === TIMED_OUT_STATUS;
        this.options.report?.warn(
          timedOut ? TASK_EVENT.delegationTimedOut : TASK_EVENT.delegationFailed,
          new Error(timedOut ? TIMED_OUT_STATUS : state),
          {
            [TASK_ID_ATTRIBUTE]: taskId,
            [REQUEST_ID_ATTRIBUTE]: requestId,
            [AGENT_ATTRIBUTE]: agent,
            ...(pending.sessionId ? { [SESSION_ID_ATTRIBUTE]: pending.sessionId } : {}),
          },
        );
      }
      if (task) {
        if (runId) this.markReported(task.delegation!);
        await this.deliver(task, () => this.pendingTasks.get(requestId) === pending);
      } else {
        await this.notifyModel(
          this.renderNotice({
            state,
            taskId,
            subject,
            agent,
            result,
            runId,
            listComplete: false,
            routine: false,
            commitError,
          }),
        );
      }
    } finally {
      this.pendingTasks.delete(requestId);
      this.progress.delete(requestId);
      this.settlingRequests.delete(requestId);
      this.options.onChange?.();
    }
  }

  /** Launch provenance; a failing reader never blocks delegation. */
  private planOrigin(): { originModes?: string[]; planFlavor?: string } {
    try {
      const context = this.options.getPlanContext?.();
      return {
        ...(context?.modes?.length ? { originModes: [...context.modes] } : {}),
        ...(context?.planFlavor ? { planFlavor: context.planFlavor } : {}),
      };
    } catch (error) {
      this.options.report?.warn(TASK_EVENT.delegationRequestFailed, error, { source: 'plan_origin' });
      return {};
    }
  }

  private markReported(delegation: TaskDelegation): void {
    const { runId } = delegation;
    if (!runId) return;
    void Promise.resolve()
      .then(async () => {
        const children = this.options.childSessions?.();
        if (!children?.markReported) return;
        // Without a persisted receipt, never release a live child on a synthetic failure.
        if (!children.stored && delegation.state === FAILED_STATE && children.get(runId)?.state() !== FAILED_STATE)
          return;
        if (children.stored && !(await this.delivery.isSettled(children, delegation))) return;
        await children.markReported(runId);
      })
      .catch(() => this.report(TASK_EVENT.delegationResponseFailed, new Error('Child reporting failed')));
  }

  private deliver(task: Task, isCurrent: () => boolean): Promise<void> {
    return this.delivery.claim(() => this.claimDelivery(task, isCurrent));
  }

  private async claimDelivery(task: Task, isCurrent: () => boolean): Promise<void> {
    const delegation = task.delegation;
    if (!delegation || !this.options.notify || !isCurrent()) return;
    const { requestId } = delegation;
    // Recovery's snapshot may already be stale after waiting behind another admission.
    const claim = await this.options.store
      .mutate((document) => {
        if (!isCurrent()) return { value: undefined };
        const index = document.tasks.findIndex(
          (entry) => entry.delegation?.requestId === requestId && entry.delegation.delivery === 'pending',
        );
        if (index < 0) return { value: undefined };
        const current = document.tasks[index];
        const leg = current.delegation!;
        const sessionId = this.options.getSessionId?.();
        if (leg.sessionId && sessionId && leg.sessionId !== sessionId) return { value: undefined };
        const { state, agent, result, runId, originModes, planFlavor } = leg;
        if (state === 'requested' || state === 'running') return { value: undefined };
        const tasks = [...document.tasks];
        tasks[index] = { ...current, delegation: { ...leg, delivery: 'uncertain' } };
        const routine = isStanding(current);
        // Simultaneous completions can both be committed before either claims its handoff.
        const listComplete =
          state === COMPLETED_STATE &&
          !routine &&
          isTaskListComplete(tasks) &&
          !tasks.some((other) => other.status === COMPLETED_STATE && other.delegation?.delivery === 'pending');
        const message = this.renderNotice({
          state,
          agent,
          result,
          runId: runId ?? requestId,
          taskId: current.id,
          subject: current.subject,
          routine,
          reviewRequired: !routine && current.status !== COMPLETED_STATE,
          protectedRun: !!current.binding,
          listComplete,
          requestId,
          ...(originModes ? { originModes } : {}),
          ...(planFlavor ? { planFlavor } : {}),
        });
        const { customType, content, display } = message;
        const conversationId = this.options.getConversationId?.();
        return {
          document: { ...document, tasks },
          transcript: {
            requestId,
            sessionId: leg.sessionId ?? sessionId ?? '',
            conversationId,
            customType,
            content,
            display,
            // The wake is the canonical result; this transcript copy is its journal.
            metadata: taskMetadata(message.metadata, this.options.canWake?.() === false),
          },
          value: { message, conversationId },
        };
      })
      .catch(() => {
        // Do not send an unrecorded wake or include the notice in diagnostics.
        this.options.onNotifyError(
          new Error('Could not save the notification for task #' + task.id + '. Delivery remains pending.'),
          task.id,
        );
        return undefined;
      });
    if (!claim?.value) return;
    this.options.onTranscriptQueued?.();
    const { message, conversationId } = claim.value;
    const admissionKey = 'task-notice:' + task.id + ':' + requestId;
    const admit = () =>
      isCurrent() && this.options.getConversationId?.() === conversationId
        ? this.notifyModel(message, true, admissionKey)
        : Promise.resolve<TaskDelegation['delivery']>('pending');
    // An ambiguous admission is never repeated here: the stable admission key lets the host dedupe a later
    // recovery delivery, and rebind recovers the saved result (plan 6.4).
    const outcome = await admit();
    if (outcome === 'uncertain') return;
    // Once the callback runs a pending receipt may have committed and been claimed
    // again. Retry only before that point, never replaying admission or publication.
    let entered = false;
    const saveReceipt = () =>
      this.options.store.mutate((document) => {
        entered = true;
        const index = document.tasks.findIndex(
          (entry) => entry.delegation?.requestId === requestId && entry.delegation.delivery === 'uncertain',
        );
        if (index < 0) return { value: false };
        const tasks = [...document.tasks];
        tasks[index] = { ...tasks[index], delegation: { ...tasks[index].delegation!, delivery: outcome } };
        return { document: { ...document, tasks }, value: true };
      });
    try {
      await saveReceipt();
    } catch (error) {
      if (entered || !isCurrent()) throw error;
      await saveReceipt();
    }
  }

  private renderNotice(settlement: {
    state: SettlementState;
    taskId: number;
    subject: string;
    agent: string;
    result: TaskDelegation['result'];
    listComplete: boolean;
    routine: boolean;
    reviewRequired?: boolean;
    protectedRun?: boolean;
    commitError?: string;
    runId?: string;
    requestId?: string;
    originModes?: readonly string[];
    planFlavor?: string;
  }): RenderedNotice {
    const { state, taskId, subject, agent, result, listComplete, routine, commitError, runId } = settlement;
    const [key, fallback] = commitError
      ? NOTICE_UNSAVED
      : state === COMPLETED_STATE
        ? settlement.protectedRun
          ? ([
              'task.notify.review',
              'Subagent {agent} returned a result for #{id}: {subject}. Not credited. Submit execution record IDs as evidence for review.',
            ] as const)
          : routine
            ? NOTICE_ROUTINE
            : settlement.reviewRequired
              ? ([
                  'task.notify.outcomeReview',
                  'Subagent {agent} returned a result for task #{id}: {subject}. Verify the outcome before completing the task.',
                ] as const)
              : NOTICE_COMPLETED
        : state === CANCELLED_STATE
          ? NOTICE_CANCELLED
          : result?.status === TIMED_OUT_STATUS
            ? NOTICE_TIMED_OUT
            : NOTICE_FAILED;
    const vars = { agent, id: String(taskId), subject, state };
    const headline = formatMessage(fallback, vars);

    const lines = [headline];
    if (runId) lines.push('Run: ' + runId);
    if (commitError) lines.push(`Store error: ${commitError}`);
    if (listComplete) {
      lines.push('', MSG_ALL_COMPLETE_CLEAR);
    }
    if (result?.error) lines.push(`Error: ${result.error}`);
    if (result?.output) lines.push('', result.output);
    if (result?.outputPath) lines.push('', `Full output: ${result.outputPath}`);

    return {
      customType: NOTIFY_CUSTOM_TYPE,
      content: lines.join('\n'),
      display: true,
      metadata: buildSubagentEntryMetadata({
        source: 'po-task',
        deliveryKind: 'task',
        primaryResult: true,
        agent,
        status: commitError ? 'unsaved' : state,
        ...(runId ? { runId } : {}),
        taskId,
        ...(settlement.requestId ? { requestId: settlement.requestId } : {}),
        subject,
        ...(settlement.originModes ? { modes: settlement.originModes } : {}),
        ...(settlement.planFlavor ? { planFlavor: settlement.planFlavor } : {}),
      }),
      notice: {
        level: state === FAILED_STATE || commitError ? 'warning' : 'info',
        taskId,
        key,
        fallback,
        vars,
      },
    };
  }

  private async notifyModel(
    message: RenderedNotice,
    transcriptQueued = false,
    requestId?: string,
  ): Promise<TaskDelegation['delivery']> {
    const notify = this.options.notify;
    if (!notify) return 'pending';
    try {
      const outcome = await notify(message, {
        triggerTurn: true,
        deliverAs: 'steer',
        transcriptQueued,
        ...(requestId ? { requestId } : {}),
      });
      return outcome ?? 'admitted';
    } catch (error) {
      // The delegation state is already committed to the store, so a failed
      // notification costs the model its wake-up, not the result. Report it
      // rather than rethrowing, which would strand the settled run.
      this.options.onNotifyError(error, message.notice.taskId);
      return 'uncertain';
    }
  }

  /**
   * Rewrite the task carrying `requestId`, returning the updated task as the mutation value.
   *
   * Terminal delegations are left alone. The document here is the freshest one,
   * read under the store lock, which is the only place the check is meaningful:
   * a `started` event can land after a cancel already settled the run, and
   * without this guard its write would resurrect a delegation that nothing is
   * tracking any more.
   */
  private patchDelegation(
    document: TaskDocument,
    requestId: string,
    patch: (task: Task, delegation: TaskDelegation) => Task,
  ): { document?: TaskDocument; value: Task | undefined } {
    const index = document.tasks.findIndex((task) => task.delegation?.requestId === requestId);
    if (index === -1) return { value: undefined };

    const task = document.tasks[index];
    if (!isDelegationActive(task)) return { value: undefined };

    const updated = patch(task, task.delegation!);
    if (updated === task) return { value: undefined };
    const tasks = [...document.tasks];
    tasks[index] = updated;
    return { document: { ...document, tasks }, value: updated };
  }

  dispose(): void {
    this.unbind();
    this.reset();
  }

  /** Clear one Pi session's transient delegation state without losing service injection. */
  reset(): void {
    this.generation++;
    this.delivery = this.createDelivery();
    this.listening = false;
    const changed = this.pendingTasks.size > 0 || this.progress.size > 0;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    this.pendingTasks.clear();
    this.settlingRequests.clear();
    this.progress.clear();
    if (changed) this.options.onChange?.();
  }
}
