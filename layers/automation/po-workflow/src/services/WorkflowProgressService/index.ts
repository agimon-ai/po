import { Schema as S } from 'effect';
/**
 * Progress log for a workflow run, kept as events in the workflow store.
 *
 * DESIGN PATTERNS:
 * - One `progress` event per transition, under the generation that made it. The
 *   store is shared by every process and host, so a transition is visible to any
 *   reader the moment it commits and survives a crash.
 * - Best-effort writes. Progress is an observability signal, never a
 *   correctness one, so a failure to record must not fail the run.
 * - A recovered run keeps its history: readers fold every earlier generation of
 *   the lineage before the one asked for.
 *
 * CODING STANDARDS:
 * - Named exports only
 * - Explicit return types on exported members
 *
 * AVOID:
 * - Reading progress from files: the store is the only authority
 * - Throwing from `record`: the run is the product, this is the commentary
 */
import { Effect, Layer } from 'effect';

import { WorkflowExecutionError } from '../../dataTypes/WorkflowExecutionError';
import { WorkflowStoreError } from '../../dataTypes/WorkflowStoreError';
import { WorkflowProgressEventSchema } from '../../schemas/workflowEngine';
import type { StepExecutionRef, WorkflowProgressEvent } from '../../schemas/workflowEngine';
import { WorkflowProgress } from '../workflowLayers';
import type { WorkflowEvent, WorkflowStorePort } from '../workflowStore/type';

/** The store event kind a progress transition is recorded under. */
export const PROGRESS_EVENT_KIND = 'progress';

/**
 * Job names the engine records for the `pre:` and `post:` blocks.
 *
 * Those blocks are not jobs, but they run steps and a reader wants to see them,
 * so they are recorded as pseudo-jobs under these reserved names. Exported so a
 * reader can tell a phase from a real job without hardcoding the strings the
 * writer happens to use.
 */
export const PHASE_JOB_PRE = 'pre';
export const PHASE_JOB_POST = 'post';

/** Whether a recorded job is a real job or one of the two phase blocks. */
export type WorkflowRunPhase = 'job' | typeof PHASE_JOB_POST | typeof PHASE_JOB_PRE;

/** Classify a recorded job name as a phase block or a real job. */
export function workflowRunPhase(job: string): WorkflowRunPhase {
  if (job === PHASE_JOB_PRE) return PHASE_JOB_PRE;
  if (job === PHASE_JOB_POST) return PHASE_JOB_POST;
  return 'job';
}

export type WorkflowProgressInput = Omit<WorkflowProgressEvent, 'at'>;

/** Where a run's transitions are recorded: the store and the generation making them. */
export interface WorkflowProgressSink {
  readonly store: WorkflowStorePort;
  readonly runId: string;
  /** Told after each recorded transition, so local watchers need not wait for a sweep. */
  readonly onRecorded?: () => void;
  /** Told when recording or `onRecorded` fails, since the failure is not thrown to the run. */
  readonly reportFailure: (message: string) => void;
}

/** Records job and step transitions for one run. */
export class WorkflowProgressService {
  constructor(
    private readonly sink: WorkflowProgressSink | undefined,
    private readonly now: () => string = () => new Date().toISOString(),
  ) {}

  /**
   * Record one transition.
   *
   * Reports write failures instead of throwing: a busy or unavailable database
   * should not turn a passing workflow into a failing one.
   */
  async record(event: WorkflowProgressInput): Promise<void> {
    if (!this.sink) return;
    try {
      await this.sink.store.appendEvent(this.sink.runId, {
        kind: PROGRESS_EVENT_KIND,
        payload: { ...event, at: this.now() },
      });
      this.sink.onRecorded?.();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.sink.reportFailure(`Workflow run ${this.sink.runId} progress record failed: ${message}\n`);
    }
  }

  recordEffect(event: WorkflowProgressInput): Effect.Effect<void> {
    return Effect.promise(() => this.record(event));
  }

  jobStarted(job: string, index: number, total: number): Promise<void> {
    return this.record({ type: 'job', status: 'running', job, index, total });
  }

  jobFinished(
    job: string,
    status: 'completed' | 'failed' | 'pause_requested' | 'paused' | 'resumed',
    reason?: string,
  ): Promise<void> {
    return this.record({ type: 'job', status, job, ...(reason ? { reason } : {}) });
  }

  /** A job a forward jump passed over: it never ran, so it never started either. */
  jobSkipped(job: string, reason?: string): Promise<void> {
    return this.record({ type: 'job', status: 'skipped', job, ...(reason ? { reason } : {}) });
  }

  /** `group` names the parallel group a step runs in, beside the other steps of that group. */
  stepStarted(job: string, step: string, index: number, total: number, group?: string): Promise<void> {
    return this.record({ type: 'step', status: 'running', job, step, index, total, ...(group ? { group } : {}) });
  }

  /** A host executor started the step; the ref says where a reader can follow it. */
  stepExecutionStarted(job: string, step: string, ref: StepExecutionRef): Promise<void> {
    return this.record({ type: 'step', status: 'running', job, step, ref });
  }

  stepFinished(
    job: string,
    step: string,
    status: 'completed' | 'failed' | 'pause_requested' | 'paused' | 'resumed',
    reason?: string,
  ): Promise<void> {
    return this.record({ type: 'step', status, job, step, ...(reason ? { reason } : {}) });
  }
}

export function WorkflowProgressLayer(
  sink: WorkflowProgressSink | undefined,
  now?: () => string,
): Layer.Layer<WorkflowProgress> {
  return Layer.effect(
    WorkflowProgress,
    Effect.sync(() => new WorkflowProgressService(sink, now)),
  );
}

/** How far a reader has read each generation of a lineage, by run ID. */
export type WorkflowProgressCursor = Readonly<Record<string, number>>;

/** Whatever a run has recorded since a cursor, and the advanced cursor. */
export interface WorkflowProgressTail {
  events: WorkflowProgressEvent[];
  cursor: WorkflowProgressCursor;
}

function progressEvents(events: readonly WorkflowEvent[]): WorkflowProgressEvent[] {
  const parsed: WorkflowProgressEvent[] = [];
  for (const event of events) {
    if (event.kind !== PROGRESS_EVENT_KIND) continue;
    const result = S.decodeUnknownResult(WorkflowProgressEventSchema)(event.payload);
    if (result._tag === 'Success') parsed.push(result.success);
  }
  return parsed;
}

/** The generations whose progress a run shows: its lineage up to and including itself. */
async function progressGenerations(store: WorkflowStorePort, runId: string): Promise<string[]> {
  const lineage = await store.listLineageRunIds(runId);
  return lineage.length ? lineage : [runId];
}

/**
 * Read only what a run has recorded since `cursor`.
 *
 * Store sequences are per generation, so the cursor keeps one position per
 * generation. A recovered run's earlier generations are finished, and a reader
 * that already drained them reads nothing more from them.
 */
export async function readWorkflowProgressFrom(
  store: WorkflowStorePort,
  runId: string,
  cursor: WorkflowProgressCursor = {},
): Promise<WorkflowProgressTail> {
  const next: Record<string, number> = { ...cursor };
  const events: WorkflowProgressEvent[] = [];
  for (const generation of await progressGenerations(store, runId)) {
    // Pages until a generation is drained; the store caps each read.
    for (;;) {
      const recorded = await store.eventsAfter(generation, next[generation] ?? 0);
      const last = recorded.at(-1);
      if (!last) break;
      next[generation] = last.sequence;
      events.push(...progressEvents(recorded));
    }
  }
  return { events, cursor: next };
}

/** Read a run's whole progress log, earlier generations first. */
export async function readWorkflowProgress(store: WorkflowStorePort, runId: string): Promise<WorkflowProgressEvent[]> {
  return (await readWorkflowProgressFrom(store, runId)).events;
}

function toProgressReadError(operation: string, cause: unknown): WorkflowStoreError | WorkflowExecutionError {
  if (cause instanceof WorkflowStoreError) return cause;
  const message = cause instanceof Error ? cause.message : String(cause);
  return new WorkflowExecutionError({
    message,
    code: 'WORKFLOW_PROGRESS_READ_FAILED',
    context: { operation },
    cause,
  });
}

export function readWorkflowProgressFromEffect(
  store: WorkflowStorePort,
  runId: string,
  cursor: WorkflowProgressCursor = {},
): Effect.Effect<WorkflowProgressTail, WorkflowStoreError | WorkflowExecutionError> {
  return Effect.tryPromise({
    try: () => readWorkflowProgressFrom(store, runId, cursor),
    catch: (cause) => toProgressReadError('readWorkflowProgressFrom', cause),
  });
}

export function readWorkflowProgressEffect(
  store: WorkflowStorePort,
  runId: string,
): Effect.Effect<WorkflowProgressEvent[], WorkflowStoreError | WorkflowExecutionError> {
  return Effect.tryPromise({
    try: () => readWorkflowProgress(store, runId),
    catch: (cause) => toProgressReadError('readWorkflowProgress', cause),
  });
}

/** Every state a recorded job or step can be in. */
export type WorkflowProgressStatus =
  | 'completed'
  | 'failed'
  | 'pause_requested'
  | 'paused'
  | 'resumed'
  | 'running'
  | 'skipped';

export interface WorkflowProgressStep {
  name: string;
  status: WorkflowProgressStatus;
  reason?: string;
  /** Where a host executor ran the step, kept after it finishes. */
  ref?: StepExecutionRef;
  /** The parallel group the step ran in, when it ran beside others. */
  group?: string;
}

export interface WorkflowProgressJob {
  name: string;
  status: WorkflowProgressStatus;
  steps: WorkflowProgressStep[];
  index?: number;
  total?: number;
  reason?: string;
}

/**
 * Fold the event log into the current job tree.
 *
 * Later events win, so a job that started and later failed reads as failed.
 * This is what a progress view renders: completed jobs collapse, the running
 * one expands.
 */
export function summarizeWorkflowProgress(events: WorkflowProgressEvent[]): WorkflowProgressJob[] {
  const jobs = new Map<string, WorkflowProgressJob>();

  for (const event of events) {
    const job = jobs.get(event.job) ?? { name: event.job, status: 'running', steps: [] };
    if (event.type === 'job') {
      job.status = event.status;
      if (event.index !== undefined) job.index = event.index;
      if (event.total !== undefined) job.total = event.total;
      if (event.reason) job.reason = event.reason;
    } else if (event.step) {
      const existing = job.steps.find((step) => step.name === event.step);
      if (existing) {
        existing.status = event.status;
        if (event.reason) existing.reason = event.reason;
        if (event.ref) existing.ref = event.ref;
        if (event.group) existing.group = event.group;
      } else {
        job.steps.push({
          name: event.step,
          status: event.status,
          ...(event.reason ? { reason: event.reason } : {}),
          ...(event.ref ? { ref: event.ref } : {}),
          ...(event.group ? { group: event.group } : {}),
        });
      }
    }
    jobs.set(event.job, job);
  }

  return [...jobs.values()];
}

/** The job and step a run is on right now, for a one-line status. */
export function currentWorkflowPosition(
  jobs: WorkflowProgressJob[],
): { job: string; step?: string; index?: number; total?: number } | undefined {
  const running = jobs.find((job) => job.status === 'running');
  if (!running) return undefined;
  const step = running.steps.find((candidate) => candidate.status === 'running');
  return { job: running.name, step: step?.name, index: running.index, total: running.total };
}
