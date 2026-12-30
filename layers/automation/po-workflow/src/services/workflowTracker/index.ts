import { PO_CODEMODE_CONTRACT, type PoCodemodeRun } from '@agimon-ai/po-core/codemode';
import { writeFileAtomic } from '@agimon-ai/po-core/platform';
import { runCleanups } from '@agimon-ai/po-core/pluginAbi';
import { sha256 } from '@agimon-ai/po-core/runtimeIdentity';
import {
  PO_TEAM_INLINE_RESUME_QUERY,
  PO_TEAM_INLINE_RUN_EVENT,
  type TeamInlineRunEvent,
} from '@agimon-ai/po-session/delegation';
import { Effect, Exit, FiberMap, Scope, Semaphore } from 'effect';
import type * as Zod from 'zod/v3';

import { dynamicWorkflowDeclarations } from '../../constants/dynamicWorkflowDeclarations';
import { DEFAULT_WORKFLOW_HOME } from '../../constants/workflow';
import { WorkflowAuthorizationError } from '../../dataTypes/WorkflowAuthorizationError';
import {
  workflowBoundaryCause,
  workflowBoundaryFailure,
  WorkflowRefusal,
} from '../../dataTypes/workflowBoundaryFailure';
import { WorkflowConfigurationError } from '../../dataTypes/WorkflowConfigurationError';
import { WorkflowExecutionError } from '../../dataTypes/WorkflowExecutionError';
import { WorkflowLifecycleError } from '../../dataTypes/WorkflowLifecycleError';
import { WorkflowRecoveryError } from '../../dataTypes/WorkflowRecoveryError';
import { WorkflowReferenceError } from '../../dataTypes/WorkflowReferenceError';
import type {
  DynamicWorkflowAgent,
  DynamicWorkflowGroup,
  DynamicWorkflowItem,
  DynamicWorkflowPhase,
  DynamicWorkflowRun,
  DynamicWorkflowShape,
  DynamicWorkflowSnapshot,
  DynamicWorkflowStatus,
} from '../../types/dynamicWorkflow';
import { createAsyncContext } from '../workflowHost/asyncContext';
import { join, resolve, path as hostPath } from '../workflowHost/path';
import { runWorkflowBoundary } from '../workflowInvocation';
import { createUnmountedWorkflowInvocation, workflowPromise } from '../workflowRuntime';
import { createKeyedSemaphore } from '../workflowRuntime/concurrency';
import type { WorkflowRuntimeContext } from '../workflowRuntime/type';
import { isWorkflowSession } from '../workflowSession';
import type {
  WorkflowDynamicRun,
  WorkflowDynamicStatus,
  WorkflowDynamicStepKey,
  WorkflowJsonObject,
} from '../workflowStore/type';
import { decorateWorkflowNamespace, loadMastra } from './loadMastra';
import type {
  DynamicWorkflowRecord,
  JournalEntry,
  WorkflowTracker,
  WorkflowTrackerMount,
  WorkflowTrackerOptions,
} from './type';

// po-codemode is optional: resolve its services through Effect DI tags and take only its types.

interface RawStep {
  id: string;
  execute: (params: Record<string, unknown>) => Promise<unknown>;
}
interface RawRun {
  runId: string;
  start: (options: Record<string, unknown>) => Promise<Record<string, unknown>>;
  cancel: () => Promise<unknown>;
}
interface RawWorkflow extends RawStep {
  then(step: RawStep): RawWorkflow;
  parallel(steps: RawStep[]): RawWorkflow;
  branch(steps: [(params: Record<string, unknown>) => Promise<boolean>, RawStep][]): RawWorkflow;
  foreach(step: RawWorkflow, options: { concurrency: (params: { inputData: unknown }) => number }): RawWorkflow;
  commit(): RawWorkflow;
  createRun(options?: Record<string, unknown>): Promise<RawRun>;
}
interface Factories {
  createStep(options: Record<string, unknown>): RawStep;
  createWorkflow(options: Record<string, unknown>): RawWorkflow;
  z: typeof Zod.z;
}
interface Definition {
  raw: RawStep;
  shape: DynamicWorkflowShape;
  workflow?: {
    raw: RawWorkflow;
    committed: boolean;
    foreach: Map<string, DynamicWorkflowShape>;
    nested: Map<string, DynamicWorkflowShape>;
  };
}
interface Execution {
  root: DynamicWorkflowRun;
  ordinal: number;
  path: JournalEntry['path'];
  definition: Definition;
  item: DynamicWorkflowItem;
  boundaryErrors: string[];
  shape: DynamicWorkflowShape;
}
interface PhaseOwner {
  execution: Execution;
  phase: DynamicWorkflowPhase;
}

const object = (value: unknown, name: string): Record<string, unknown> => {
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    throw new WorkflowConfigurationError({
      message: `${name} must be an object.`,
      code: 'DYNAMIC_WORKFLOW_INVALID_OBJECT',
    });
  return value as Record<string, unknown>;
};
const options = (value: unknown, keys: string[], name: string): Record<string, unknown> => {
  const result = object(value, name);
  for (const key of Object.keys(result))
    if (!keys.includes(key))
      throw new WorkflowConfigurationError({
        message: `${name}.${key} is not supported by tracked workflows.`,
        code: 'DYNAMIC_WORKFLOW_UNSUPPORTED_OPTION',
      });
  return result;
};
const label = (value: unknown): string => {
  if (typeof value !== 'string' || !value.trim() || value.length > 160)
    throw new WorkflowConfigurationError({
      message: 'Workflow and step ids must be non-empty strings of at most 160 characters.',
      code: 'DYNAMIC_WORKFLOW_INVALID_ID',
    });
  return value;
};
const callbackParameters = (params: Record<string, unknown>): Record<string, unknown> => ({
  inputData: params.inputData,
  runId: params.runId,
  abortSignal: params.abortSignal,
  ...(typeof params.getInitData === 'function' ? { getInitData: params.getInitData } : {}),
});
/** Reject the host wrapper on abort; late guest settlement cannot write tracked state. */
const callbackWithAbort = (callback: () => unknown, signal: AbortSignal): Effect.Effect<unknown, unknown> =>
  Effect.callback<unknown, unknown>((resume) => {
    if (signal.aborted) return resume(Effect.fail(signal.reason));
    const abort = () => {
      signal.removeEventListener('abort', abort);
      resume(Effect.fail(signal.reason));
    };
    signal.addEventListener('abort', abort, { once: true });
    Promise.resolve()
      .then(() => {
        signal.throwIfAborted();
        return callback();
      })
      .then(
        (value) => {
          signal.removeEventListener('abort', abort);
          resume(Effect.succeed(value));
        },
        (error) => {
          signal.removeEventListener('abort', abort);
          resume(Effect.fail(error));
        },
      );
    return Effect.sync(() => {
      signal.removeEventListener('abort', abort);
    });
  });
const callbackSignal = (binding: AbortSignal, params: Record<string, unknown>): AbortSignal =>
  params.abortSignal instanceof AbortSignal ? AbortSignal.any([binding, params.abortSignal]) : binding;
const validateDefinition = (def: Record<string, unknown>) => {
  if (def.description !== undefined && (typeof def.description !== 'string' || def.description.length > 500))
    throw new WorkflowConfigurationError({
      message: 'description must be a string of at most 500 characters.',
      code: 'DYNAMIC_WORKFLOW_INVALID_DESCRIPTION',
    });
  for (const field of ['inputSchema', 'outputSchema']) {
    const schema = object(def[field], field);
    if (typeof schema.safeParse !== 'function')
      throw new WorkflowConfigurationError({
        message: `${field} must be a Zod schema.`,
        code: 'DYNAMIC_WORKFLOW_INVALID_SCHEMA',
      });
  }
};
// safety-cap: bound tracker error text
const errorText = (error: unknown): string =>
  (error && typeof error === 'object' && 'message' in error && typeof error.message === 'string'
    ? error.message
    : String(error)
  ).slice(0, 500);
const asError = (error: unknown): Error =>
  error instanceof Error
    ? error
    : new WorkflowExecutionError({
        message: errorText(error),
        code: 'DYNAMIC_WORKFLOW_ERROR',
        cause: error,
      });
const status = (value: unknown): DynamicWorkflowStatus => {
  if (value === 'success') return 'completed';
  if (value === 'canceled' || value === 'cancelled') return 'stopped';
  if (value === 'failed') return 'failed';
  throw new WorkflowConfigurationError({
    message: `Unsupported Mastra result status: ${String(value)}.`,
    code: 'DYNAMIC_WORKFLOW_UNSUPPORTED_STATUS',
  });
};
const counts = (): Record<DynamicWorkflowStatus, number> => ({
  pending: 0,
  running: 0,
  completed: 0,
  failed: 0,
  stopped: 0,
  skipped: 0,
});
/** A team.run call a step started, kept so a rerun of the step continues its conversation. */
interface SavedAgent {
  runId: string;
  promptHash: string;
}
interface RecordEntry {
  recordId: string;
  /** The immutable source the record was created with. */
  source: string;
  record: DynamicWorkflowRecord;
}
const RECORD_STATUSES: readonly string[] = ['running', 'interrupted', 'stopped', 'completed', 'failed'];
const RESUMABLE_STATUSES: readonly WorkflowDynamicStatus[] = ['running', 'interrupted'];
const isTerminalStatus = (value: WorkflowDynamicStatus): boolean =>
  value === 'completed' || value === 'failed' || value === 'stopped';
const stepKey = (ordinal: number, path: string) => `${ordinal}:${path}`;
const agentMapKey = (key: WorkflowDynamicStepKey) => JSON.stringify([key.ordinal, key.path, key.callIndex]);
const UNCERTAIN_STEP =
  'was interrupted while running, so whether its effect happened is unknown. Check its effect, then resume with { retryUncertain: true } to run it again.';
const json = (value: unknown): string | undefined => {
  try {
    return JSON.stringify(value, (_key, item: unknown) => {
      if (
        typeof item === 'function' ||
        typeof item === 'symbol' ||
        typeof item === 'undefined' ||
        (typeof item === 'number' && !Number.isFinite(item))
      )
        throw new WorkflowConfigurationError({
          message: 'Not JSON serializable.',
          code: 'DYNAMIC_WORKFLOW_NOT_JSON_SERIALIZABLE',
        });
      return item;
    });
  } catch {
    // Non-JSON output is deliberately not memoized.
    return undefined;
  }
};

/** The Node authority dynamic records are scoped by, the same one workflow runs use. */
const dynamicAuthority = (runtime: WorkflowRuntimeContext) => resolve(runtime.homeDirectory, DEFAULT_WORKFLOW_HOME);

const toRecordEntry = (saved: WorkflowDynamicRun): RecordEntry | undefined => {
  const state = saved.state as { roots?: unknown; runs?: unknown };
  const roots = state.roots as DynamicWorkflowRecord['roots'] | undefined;
  const runs = state.runs as DynamicWorkflowRecord['runs'];
  if (
    !Array.isArray(roots) ||
    !roots.every(
      (root) =>
        root &&
        typeof root.workflowId === 'string' &&
        Number.isSafeInteger(root.ordinal) &&
        root.ordinal >= 0 &&
        typeof root.inputHash === 'string' &&
        RECORD_STATUSES.includes(root.status),
    ) ||
    (runs !== undefined &&
      (!Array.isArray(runs) ||
        !runs.every(
          (run) =>
            run &&
            typeof run.key === 'string' &&
            Array.isArray(run.groups) &&
            run.groups.every(
              (group) =>
                group && Array.isArray(group.items) && group.items.every((item) => item && Array.isArray(item.phases)),
            ),
        )))
  )
    return undefined;
  return {
    recordId: saved.recordId,
    source: saved.source,
    record: {
      sessionId: saved.ownerSessionId,
      sourceHash: saved.sourceHash,
      status: saved.status,
      roots,
      revision: saved.revision,
      ...(runs === undefined ? {} : { runs }),
    },
  };
};

/**
 * Dynamic records in the workflow store, of one session or, without one, of every session in the
 * authority. A record whose state is malformed is skipped, not run.
 */
export async function listDynamicWorkflowRecords(
  runtime: WorkflowRuntimeContext,
  sessionId?: string,
  authorityId = dynamicAuthority(runtime),
  statuses?: readonly WorkflowDynamicStatus[],
): Promise<RecordEntry[]> {
  const store = runtime.workflowStore?.();
  if (!store) return [];
  const found: RecordEntry[] = [];
  for (const saved of await store.listDynamicRuns(authorityId, sessionId, statuses)) {
    const entry = toRecordEntry(saved);
    if (entry) found.push(entry);
  }
  return found;
}

/** Acquire before publication: PoInvocation cannot admit work until all roots return. */
export const makeTrackerBindings = Effect.gen(function* () {
  const fork = yield* FiberMap.makeRuntime<never, symbol>();
  return () => {
    let signal: AbortSignal | undefined;
    const fiber = fork(
      Symbol('workflow-binding'),
      Effect.callback<never>((_, cancellation) => {
        signal = cancellation;
      }),
    );
    if (!signal) throw new WorkflowLifecycleError({ message: 'dynamicWorkflow execution is disposed.' });
    return { signal, close: () => fiber.interruptUnsafe() };
  };
});

type TrackerBindings = Effect.Success<typeof makeTrackerBindings>;

/** Mastra executes. This observer only decorates constructors and lifecycle calls. */
export async function createWorkflowTracker(
  config: WorkflowTrackerOptions,
  warn: (message: string) => void = () => undefined,
  bindings?: TrackerBindings,
): Promise<WorkflowTracker> {
  let factories: Factories | undefined;
  let loadedMastra: ReturnType<typeof loadMastra> | undefined;
  const loadFactories = (): Factories => {
    if (!factories) {
      const loaded = (loadedMastra = loadMastra(config.moduleLoader, config.asyncContext));
      if (loaded.edge) {
        (loaded.workflows as { setInvocation?: (next: typeof invocation) => void }).setInvocation?.(invocation);
      }
      const workflow = loaded.workflows as Pick<Factories, 'createStep' | 'createWorkflow'>;
      factories = { ...workflow, z: (loaded.zod as Pick<Factories, 'z'>).z };
    }
    return factories;
  };
  const now = config.now ?? Date.now;
  const invocation = config.runtime?.invocation ?? createUnmountedWorkflowInvocation();
  const runTracker = <A, E>(operation: string, effect: Effect.Effect<A, E>) =>
    runWorkflowBoundary(invocation, operation, effect);
  const trackerScope = bindings ? undefined : Scope.makeUnsafe();
  const openBindingScope =
    bindings ?? (await runTracker('tracker_scope_init', makeTrackerBindings.pipe(Scope.provide(trackerScope!))));
  const roots: DynamicWorkflowRun[] = [];
  const context = createAsyncContext<PhaseOwner>(config.asyncContext);
  const runContext = createAsyncContext<Execution>(config.asyncContext);
  const children = new Map<string, PhaseOwner>();
  const activePhases = new Set<PhaseOwner>();
  const unlinkedAgents = new Map<string, DynamicWorkflowAgent>();
  const boundaryFailures = new WeakSet<DynamicWorkflowPhase>();
  const intentionalStops = new WeakSet<DynamicWorkflowPhase>();
  let revision = 0;
  let serial = 0;
  let disposed = false;
  const key = () => `workflow-${++serial}`;
  const origins = new WeakMap<DynamicWorkflowShape, string>();
  const origin = (shape: DynamicWorkflowShape) => origins.get(shape) ?? shape.key;
  const occurrence = (shape: DynamicWorkflowShape): DynamicWorkflowShape => {
    const result = { ...shape, key: key(), children: shape.children.map(occurrence) };
    origins.set(result, origin(shape));
    return result;
  };
  const findShape = (shape: DynamicWorkflowShape, source: DynamicWorkflowShape): DynamicWorkflowShape | undefined => {
    if (origin(shape) === origin(source)) return shape;
    for (const child of shape.children) {
      const found = findShape(child, source);
      if (found) return found;
    }
    return undefined;
  };
  const directSteps = (shape: DynamicWorkflowShape): DynamicWorkflowShape[] => {
    const result: DynamicWorkflowShape[] = [];
    const visit = (node: DynamicWorkflowShape): void => {
      if (node.kind === 'step') result.push(node);
      else if (node.kind === 'parallel' || node.kind === 'branch') node.children.forEach(visit);
    };
    shape.children.forEach(visit);
    return result;
  };
  const snapshot = (): DynamicWorkflowSnapshot =>
    structuredClone({
      version: 1,
      revision,
      sessionId: config.sessionId,
      ...(unlinkedAgents.size ? { unlinkedAgents: [...unlinkedAgents.values()] } : {}),
      runs: roots.map((run) => ({
        ...run,
        groups: run.groups.map((group) => ({
          ...group,
          counts: group.items.reduce((sum, item) => {
            sum[item.status]++;
            return sum;
          }, counts()),
          truncated: group.items.length > 1000,
          items: group.items.slice(0, 1000),
        })),
      })),
    });
  let publication: Promise<void> = Promise.resolve();
  let pendingWrites = 0;
  let storageError: Error | undefined;
  const publish = (dirty?: RecordEntry | readonly RecordEntry[]) => {
    revision++;
    const targetRevision = revision;
    const frame = config.publish ? snapshot() : undefined;
    /** Returns false when the observer threw: publication is best effort and the next revision supersedes it. */
    const emit = (): boolean => {
      // Observers cannot change workflow execution or strand a running item.
      try {
        if (frame) config.publish?.(frame);
        return true;
      } catch {
        return false;
      }
    };
    const targets = dirty
      ? (Array.isArray(dirty) ? dirty : [dirty]).filter((entry): entry is RecordEntry => Boolean(entry))
      : [];
    const uniqueTargets = targets.length > 1 ? [...new Set(targets)] : targets;
    if (!uniqueTargets.length) {
      if (storageError) return;
      if (pendingWrites > 0) {
        publication = publication.then(() => {
          if (!storageError) emit();
        });
        return;
      }
      emit();
      return;
    }
    pendingWrites++;
    const pending = Promise.all(uniqueTargets.map((entry) => persist(entry, targetRevision)));
    publication = Promise.all([publication, pending])
      .then(() => {
        if (!storageError) emit();
      })
      .catch((error: unknown) => {
        // Never publish a revision above the durable high-water mark. Execution surfaces the failure.
        storageError ??= asError(error);
      })
      .finally(() => {
        pendingWrites--;
      });
  };
  const flush = async () => {
    await publication;
    if (storageError) throw storageError;
  };
  const derive = (phase: DynamicWorkflowPhase) => {
    phase.status =
      boundaryFailures.has(phase) || phase.agents.some((agent) => agent.status === 'failed')
        ? 'failed'
        : intentionalStops.has(phase)
          ? 'stopped'
          : phase.executionStatus;
  };
  const summarize = (item: DynamicWorkflowItem) => {
    item.status = item.phases.some((phase) => phase.status === 'failed')
      ? 'failed'
      : item.phases.some((phase) => phase.status === 'running')
        ? 'running'
        : item.phases.some((phase) => phase.status === 'stopped')
          ? 'stopped'
          : item.phases.every((phase) => phase.status === 'skipped')
            ? 'skipped'
            : item.phases.some((phase) => phase.status === 'pending')
              ? 'pending'
              : 'completed';
  };
  const update = (owner: PhaseOwner) => {
    derive(owner.phase);
    summarize(owner.execution.item);
    publish(recordOf(owner));
  };
  const terminal = (execution: Execution, outcome: DynamicWorkflowStatus, root: boolean, engineOutcome = outcome) => {
    const relevant = new Set<string>();
    const visit = (shape: DynamicWorkflowShape): void => {
      if (shape.kind === 'foreach') return;
      if (shape.kind === 'step') relevant.add(shape.key);
      else shape.children.forEach(visit);
    };
    visit(execution.shape);
    for (const phase of execution.item.phases) {
      if (!root && !relevant.has(phase.key)) continue;
      if (phase.executionStatus === 'pending') phase.executionStatus = 'skipped';
      else if (phase.executionStatus === 'running') phase.executionStatus = outcome;
      derive(phase);
    }
    if (execution.item.phases.length) summarize(execution.item);
    else execution.item.status = outcome;
    if (
      execution.root.groups.some(
        (group) =>
          group.key.startsWith(`${execution.item.key}/`) && group.items.some((item) => item.status === 'failed'),
      )
    )
      execution.item.status = 'failed';
    if (root) {
      execution.root.executionStatus = engineOutcome;
      execution.root.status = execution.root.groups.some((group) =>
        group.items.some((item) => item.status === 'failed'),
      )
        ? 'failed'
        : outcome;
      execution.root.finishedAt = now();
      for (const group of execution.root.groups)
        for (const item of group.items) {
          if (item.status === 'pending') {
            item.status = 'skipped';
            for (const phase of item.phases)
              if (phase.executionStatus === 'pending') phase.status = phase.executionStatus = 'skipped';
          }
        }
      const completed = roots.filter((run) => run.executionStatus !== 'running');
      for (const run of completed.slice(0, -20)) {
        const ownerRecord = recordByRootKey.get(run.key);
        roots.splice(roots.indexOf(run), 1);
        for (const [id, owner] of children) if (owner.execution.root === run) children.delete(id);
        if (ownerRecord) releaseIfTerminal(ownerRecord);
      }
    }
    publish(recordOfExecution(execution));
  };
  const reconcile = (execution: Execution, result: Record<string, unknown>) => {
    if (!result.steps || typeof result.steps !== 'object') return;
    const results = result.steps as Record<string, unknown>;
    const visit = (shape: DynamicWorkflowShape): void => {
      if (shape.kind === 'step') {
        // The contract captures the exact Mastra step id as label, not an inferred display name.
        const value = results[shape.label];
        if (!value || typeof value !== 'object') return;
        const detail = value as Record<string, unknown>;
        const phase = execution.item.phases.find((phase) => phase.key === shape.key);
        if (!phase || !['success', 'failed', 'canceled', 'cancelled', 'skipped'].includes(String(detail.status)))
          return;
        phase.executionStatus = detail.status === 'skipped' ? 'skipped' : status(detail.status);
        if (typeof detail.startedAt === 'number') phase.startedAt = detail.startedAt;
        if (typeof detail.endedAt === 'number') phase.finishedAt = detail.endedAt;
        if (detail.error) phase.error = errorText(detail.error);
        derive(phase);
      } else if (shape.kind === 'parallel' || shape.kind === 'branch') shape.children.forEach(visit);
    };
    // Nested workflows reconcile their own result, which can reuse parent run ids.
    execution.shape.children.forEach(visit);
  };
  const makeItem = (definition: Definition, index: number, shape = definition.shape): DynamicWorkflowItem => {
    const phases: DynamicWorkflowPhase[] = [];
    const visit = (shape: DynamicWorkflowShape): void => {
      if (shape.kind === 'foreach') return;
      if (shape.kind === 'step')
        phases.push({ key: shape.key, label: shape.label, status: 'pending', executionStatus: 'pending', agents: [] });
      else shape.children.forEach(visit);
    };
    visit(shape);
    return { key: key(), index, label: `Item ${index + 1}`, status: 'pending', phases };
  };
  const activeCancels = new Set<() => Promise<unknown>>();
  const activeStarts = new Set<Promise<unknown>>();
  const runWrite = createKeyedSemaphore<string>();
  const records = new Map<string, RecordEntry>();
  const recordByRootKey = new Map<string, RecordEntry>();
  const activeBindings = new Map<string, number>();
  const pendingRecordWrites = new Map<string, number>();
  /** Each resumed record's saved team.run calls, by step position and call index. */
  const savedAgents = new Map<string, Map<string, SavedAgent>>();
  const registerRecord = (entry: RecordEntry) => {
    records.set(entry.recordId, entry);
    for (const saved of entry.record.roots) {
      if (saved.runKey) recordByRootKey.set(saved.runKey, entry);
    }
  };
  const releaseIfTerminal = (entry: RecordEntry) => {
    if (storageError) return;
    if (!isTerminalStatus(entry.record.status)) return;
    if ((activeBindings.get(entry.recordId) ?? 0) > 0) return;
    if ((pendingRecordWrites.get(entry.recordId) ?? 0) > 0) return;
    if (!records.delete(entry.recordId)) return;
    savedAgents.delete(entry.recordId);
    for (const saved of entry.record.roots) {
      if (saved.runKey && recordByRootKey.get(saved.runKey) === entry) recordByRootKey.delete(saved.runKey);
    }
  };
  /** The phase a team.run call belongs to: its async context, or on the edge the one running phase. */
  const currentOwner = (): PhaseOwner | undefined => {
    const owner = context.getStore();
    if (owner || !loadedMastra?.edge) return owner;
    const candidates = [...activePhases].filter(
      (owner) => owner.phase.executionStatus === 'running' && owner.execution.root.executionStatus === 'running',
    );
    return candidates.length === 1 ? candidates[0] : undefined;
  };
  const recordOfExecution = (execution: Execution) => recordByRootKey.get(execution.root.key);
  const recordOf = (owner: PhaseOwner) => recordOfExecution(owner.execution);
  const store = () => config.runtime?.workflowStore?.();
  const requireStore = () => {
    const opened = store();
    if (!opened)
      throw new WorkflowLifecycleError({
        message: 'Dynamic workflow storage is unavailable.',
        code: 'DYNAMIC_WORKFLOW_STORAGE_UNAVAILABLE',
      });
    return opened;
  };
  // ponytail: the call index assumes a step's team.run calls start in order; concurrent calls in one step may swap
  // conversations, and the prompt hash then sends the mismatched one fresh. Upgrade: a caller-supplied call key.
  const agentStep = (entry: RecordEntry, owner: PhaseOwner, index: number): WorkflowDynamicStepKey => ({
    recordId: entry.recordId,
    ordinal: owner.execution.ordinal,
    path: JSON.stringify([...owner.execution.path, { stepId: owner.phase.label }]),
    kind: 'agent',
    callIndex: index,
  });
  const persist = (entry: RecordEntry, targetRevision = revision) => {
    entry.record.revision = targetRevision;
    const savedKeys = new Set(
      entry.record.roots.map((saved) => saved.runKey).filter((value): value is string => value !== undefined),
    );
    const state = structuredClone({
      roots: entry.record.roots,
      runs: roots.filter((root) => savedKeys.has(root.key)),
    });
    entry.record.runs = state.runs;
    const update = {
      recordId: entry.recordId,
      status: entry.record.status,
      state: state as unknown as WorkflowJsonObject,
      revision: targetRevision,
    };
    pendingRecordWrites.set(entry.recordId, (pendingRecordWrites.get(entry.recordId) ?? 0) + 1);
    return runTracker(
      'tracker_persist',
      runWrite(
        entry.recordId,
        workflowPromise(() => requireStore().updateDynamicRun(update)),
      ),
    ).finally(() => {
      const remaining = (pendingRecordWrites.get(entry.recordId) ?? 1) - 1;
      if (remaining <= 0) pendingRecordWrites.delete(entry.recordId);
      else pendingRecordWrites.set(entry.recordId, remaining);
    });
  };
  /** A read-only export of the record's immutable source for import, rewritten so a local edit never sticks. */
  const exportSource = (entry: RecordEntry) =>
    Effect.gen(function* () {
      const artifactRoot = yield* workflowPromise(async () => config.artifactRoot?.());
      const runtime = config.runtime;
      if (!runtime || !artifactRoot)
        return yield* new WorkflowRefusal({ message: 'Dynamic workflow storage is unavailable.' });
      const file = join(artifactRoot, 'workflow', 'dynamic', entry.recordId, 'source.ts');
      yield* workflowPromise(() => writeFileAtomic(runtime.fs, file, entry.source, runtime.ioContext, hostPath));
      return file;
    });
  const tracker: WorkflowTracker = {
    snapshot,
    async start(execution) {
      if (disposed) return;
      const opened = store();
      if (!config.runtime || isWorkflowSession(execution) || !opened) return;
      const runtime = config.runtime;
      return runTracker(
        'tracker_start',
        Effect.gen(function* () {
          const highWater = yield* workflowPromise(() =>
            opened.maxDynamicRunRevision(dynamicAuthority(runtime), config.sessionId),
          );
          if (disposed) return;
          revision = Math.max(revision, highWater);
          const discovered = yield* workflowPromise(() =>
            listDynamicWorkflowRecords(runtime, config.sessionId, undefined, RESUMABLE_STATUSES),
          );
          const recovered: RecordEntry[] = [];
          for (const entry of discovered) {
            if (entry.record.sessionId !== config.sessionId || !RESUMABLE_STATUSES.includes(entry.record.status))
              continue;
            if (disposed) return;
            if (records.has(entry.recordId)) continue;
            registerRecord(entry);
            revision = Math.max(revision, entry.record.revision);
            for (const root of entry.record.runs ?? []) {
              root.status = root.executionStatus = 'stopped';
              root.error = 'Interrupted by a Po restart; the agent was asked to resume it.';
              roots.push(root);
            }
            recovered.push(entry);
          }
          if (!recovered.length) return;
          publish(recovered);
          // publish already enqueued this revision. Drain it once rather than revisiting earlier records.
          yield* workflowPromise(flush);
          for (const entry of recovered) {
            if (disposed) return;
            const specifier = yield* exportSource(entry);
            if (disposed) return;
            yield* Effect.uninterruptible(
              workflowPromise(async () => {
                const text = `run exec: \`await dynamicWorkflow.resume('${entry.recordId}'); return await (await import('${specifier}'))();\``;
                const requestId = `dynamic-resume:${entry.recordId}`;
                const { session } = execution;
                // The person did not write this instruction, so the transcript shows only its notice.
                if (session.admitMessage)
                  await session.admitMessage(
                    {
                      type: 'po-workflow-resume',
                      text,
                      display: true,
                      details: { notice: 'Workflow interrupted by a restart · resuming' },
                    },
                    'followUp',
                    requestId,
                  );
                else await session.admitPrompt?.(text, 'followUp', undefined, requestId);
              }),
            );
          }
        }),
      );
    },
    previousInlineRun(sessionId, promptHash) {
      if (sessionId !== config.sessionId || disposed) return undefined;
      const owner = currentOwner();
      if (!owner || owner.phase.executionStatus !== 'running') return undefined;
      const entry = recordOf(owner);
      const saved =
        entry && savedAgents.get(entry.recordId)?.get(agentMapKey(agentStep(entry, owner, owner.phase.agents.length)));
      return saved?.promptHash === promptHash ? saved.runId : undefined;
    },
    inlineRun(event: TeamInlineRunEvent & { readonly session?: true }) {
      if (event.sessionId !== config.sessionId) return;
      if (event.status === 'running') {
        if (disposed) return;
        const owner = currentOwner();
        if (!owner && loadedMastra?.edge) {
          unlinkedAgents.set(event.runId, {
            runId: event.runId,
            status: event.status,
            ...(event.session ? { session: true } : {}),
          });
          if (unlinkedAgents.size > 1000) unlinkedAgents.delete(unlinkedAgents.keys().next().value!);
          publish();
          return;
        }
        if (!owner || owner.phase.executionStatus !== 'running' || owner.execution.root.executionStatus !== 'running')
          return;
        children.set(event.runId, owner);
        if (!owner.phase.agents.some((agent) => agent.runId === event.runId)) {
          const entry = event.promptHash === undefined ? undefined : recordOf(owner);
          const opened = store();
          if (entry && opened) {
            const call = agentStep(entry, owner, owner.phase.agents.length);
            void runTracker(
              'tracker_inline_run',
              runWrite(
                entry.recordId,
                Effect.gen(function* () {
                  yield* workflowPromise(() => opened.beginDynamicStep({ ...call, promptHash: event.promptHash! }));
                  yield* workflowPromise(() => opened.settleDynamicStep({ ...call, result: event.runId }));
                }),
              ),
            )
              // Unsaved, a rerun of this step only starts the call fresh; say so rather than drop it.
              .catch((error: unknown) =>
                warn(`Inline run ${event.runId} was not saved for resume: ${errorText(error)}`),
              );
          }
          owner.phase.agents.push({
            runId: event.runId,
            status: event.status,
            ...(event.session ? { session: true } : {}),
          });
        }
        update(owner);
      } else {
        const unlinked = unlinkedAgents.get(event.runId);
        if (unlinked) {
          unlinked.status = event.status;
          publish();
          return;
        }
        const owner = children.get(event.runId);
        const agent = owner?.phase.agents.find((agent) => agent.runId === event.runId);
        if (owner && agent) {
          agent.status = event.status;
          update(owner);
        }
      }
    },
    namespace(lifetime) {
      return decorateWorkflowNamespace(
        {
          name: 'dynamicWorkflow',
          // Builders and tracked child agents; children inherit the session's mode ceiling, and each step's own calls are checked.
          access: { effect: 'session' },
          guide: 'codemode-how-to-workflow',
          summary:
            'Tracked Mastra workflows: then, parallel, branch and bounded foreach, with live child-agent transcripts in Activity.',
          declarations: dynamicWorkflowDeclarations,
          sync: ['createStep', 'createWorkflow', 'z'],
          bind(run: PoCodemodeRun) {
            if (run.sessionId !== config.sessionId)
              throw new WorkflowAuthorizationError({
                message: 'dynamicWorkflow belongs to another session.',
                code: 'DYNAMIC_WORKFLOW_SESSION_MISMATCH',
              });
            const binding = openBindingScope();
            const signal = AbortSignal.any([lifetime, run.signal, binding.signal]);
            let closed = false;
            const assert = () => {
              if (closed || disposed)
                throw new WorkflowLifecycleError({
                  message: 'dynamicWorkflow execution is disposed.',
                  code: 'DYNAMIC_WORKFLOW_DISPOSED',
                });
              signal.throwIfAborted();
            };
            let recordEntry: RecordEntry | undefined;
            let attachedRecordId: string | undefined;
            const attachRecord = (entry: RecordEntry) => {
              recordEntry = entry;
              registerRecord(entry);
              if (attachedRecordId !== entry.recordId) {
                attachedRecordId = entry.recordId;
                activeBindings.set(entry.recordId, (activeBindings.get(entry.recordId) ?? 0) + 1);
              }
            };
            let replay: Map<string, unknown> | undefined;
            /** Steps the interrupted execution started but never settled; replay refuses them. */
            let uncertain: Set<string> | undefined;
            /** Set once replay refuses an uncertain step, so the record stays resumable with the retry acknowledged. */
            let refusedUncertain = false;
            let ordinal = 0;
            const executePhase = (
              owner: PhaseOwner,
              id: string,
              callback: () => unknown,
              operationSignal: AbortSignal,
            ) =>
              Effect.gen(function* () {
                const { execution, phase } = owner;
                yield* workflowPromise(flush);
                const path: JournalEntry['path'] = [...execution.path, { stepId: id }];
                const encodedPath = JSON.stringify(path);
                const cached = stepKey(execution.ordinal, encodedPath);
                if (uncertain?.has(cached)) {
                  refusedUncertain = true;
                  return yield* new WorkflowRefusal({ message: `Dynamic workflow step "${id}" ${UNCERTAIN_STEP}` });
                }
                if (replay?.has(cached)) {
                  phase.executionStatus = 'completed';
                  return structuredClone(replay.get(cached));
                }
                const opened = recordEntry && store();
                const journal: WorkflowDynamicStepKey | undefined = opened
                  ? {
                      recordId: recordEntry!.recordId,
                      ordinal: execution.ordinal,
                      path: encodedPath,
                      kind: 'output',
                      callIndex: 0,
                    }
                  : undefined;
                // Intent before the effect: a row left started by an interruption marks the effect uncertain.
                if (journal) yield* workflowPromise(() => opened!.beginDynamicStep(journal));
                const output = yield* callbackWithAbort(callback, operationSignal)
                  .pipe(
                    Effect.flatMap((value) =>
                      Effect.try({
                        try: () => {
                          operationSignal.throwIfAborted();
                          assert();
                          if (value === undefined)
                            throw new WorkflowExecutionError({
                              message:
                                'Tracked callback returned undefined. Return null for empty output, or inspect exec diagnostics for a guest callback error.',
                              code: 'DYNAMIC_WORKFLOW_UNDEFINED_OUTPUT',
                            });
                          return value;
                        },
                        catch: workflowBoundaryFailure,
                      }),
                    ),
                  )
                  .pipe(
                    Effect.catch((error) =>
                      Effect.gen(function* () {
                        // A callback that failed on its own is retried freely; a stopped one stays uncertain.
                        if (journal && !(operationSignal.aborted || closed || disposed))
                          yield* workflowPromise(() => opened!.discardDynamicStep(journal));
                        return yield* Effect.fail(asError(workflowBoundaryCause(error)));
                      }),
                    ),
                  );
                if (journal) {
                  const encoded = json(output);
                  // Non-JSON output is deliberately not memoized: the step runs again on resume.
                  if (encoded === undefined) yield* workflowPromise(() => opened!.discardDynamicStep(journal));
                  else
                    yield* Effect.uninterruptible(
                      workflowPromise(() => opened!.settleDynamicStep({ ...journal, result: JSON.parse(encoded) })),
                    );
                }
                phase.executionStatus = 'completed';
                return output;
              });
            const rootStartSemaphore = Semaphore.makeUnsafe(1);
            const finishRecord = async (execution: Execution, cancelled: boolean) => {
              if (!recordEntry) return;
              const saved = recordEntry.record.roots[execution.ordinal]!;
              saved.status = cancelled
                ? config.closeReason?.()
                  ? 'interrupted'
                  : 'stopped'
                : refusedUncertain
                  ? 'interrupted'
                  : (execution.root.status as DynamicWorkflowRecord['status']);
              const statuses = recordEntry.record.roots.map((root) => root.status);
              recordEntry.record.status = statuses.includes('running')
                ? 'running'
                : statuses.includes('interrupted')
                  ? 'interrupted'
                  : statuses.includes('stopped')
                    ? 'stopped'
                    : statuses.includes('failed')
                      ? 'failed'
                      : 'completed';
              await persist(recordEntry);
              releaseIfTerminal(recordEntry);
            };
            const definitions = new WeakMap<object, Definition>();
            const pendingCancels = new Set<() => Promise<unknown>>();
            const pendingStarts = new Set<Promise<unknown>>();
            const stop = () => {
              closed = true;
              // Keep cancelling the remaining runs even if one cancel fails. Disposal retries active cancels.
              for (const cancel of pendingCancels) {
                void cancel().catch((error: unknown) => {
                  warn(`Could not cancel a dynamic workflow: ${errorText(error)}`);
                });
              }
            };
            signal.addEventListener('abort', stop, { once: true });
            run.onDispose(async () => {
              closed = true;
              binding.close();
              signal.removeEventListener('abort', stop);
              await Promise.allSettled([...pendingCancels].map((cancel) => cancel()));
              await Promise.allSettled(pendingStarts);
              if (attachedRecordId !== undefined) {
                const remaining = (activeBindings.get(attachedRecordId) ?? 1) - 1;
                if (remaining <= 0) activeBindings.delete(attachedRecordId);
                else activeBindings.set(attachedRecordId, remaining);
                if (recordEntry) releaseIfTerminal(recordEntry);
              }
            });
            const definitionFor = (value: unknown): Definition => {
              const definition = definitions.get(object(value, 'Tracked step'));
              if (!definition)
                throw new WorkflowReferenceError({
                  message: 'Only steps and workflows created by this dynamicWorkflow execution are supported.',
                  code: 'DYNAMIC_WORKFLOW_UNTRACKED_REFERENCE',
                });
              if (definition.workflow && !definition.workflow.committed)
                throw new WorkflowReferenceError({
                  message: 'Commit nested workflows before composing them.',
                  code: 'DYNAMIC_WORKFLOW_UNCOMMITTED_NESTED',
                });
              return definition;
            };
            const createGroup = (
              execution: Execution,
              shape: DynamicWorkflowShape,
              total: number,
              concurrency: number,
            ): DynamicWorkflowGroup => {
              const groupKey = `${execution.item.key}/${shape.key}`;
              let group = execution.root.groups.find((group) => group.key === groupKey);
              if (!group) {
                group = {
                  key: groupKey,
                  label: shape.label,
                  total,
                  counts: counts(),
                  truncated: false,
                  concurrency,
                  items: [],
                };
                execution.root.groups.push(group);
              }
              return group;
            };
            const members: Record<string, unknown> = {
              /** One unattended child session for this step, linked to the running phase. */
              async agent(value: unknown) {
                assert();
                if (run.caller !== 'main')
                  throw new WorkflowAuthorizationError({
                    message: 'dynamicWorkflow.agent needs the main agent.',
                    code: 'DYNAMIC_WORKFLOW_MAIN_AGENT_REQUIRED',
                  });
                const running = [...activePhases].some(
                  (owner) =>
                    owner.phase.executionStatus === 'running' && owner.execution.root.executionStatus === 'running',
                );
                // On the edge concurrent phases cannot be told apart; the run is then kept unlinked.
                if (!currentOwner() && !(loadedMastra?.edge && running))
                  throw new WorkflowLifecycleError({
                    message: 'dynamicWorkflow.agent runs only inside a running createStep execute callback.',
                    code: 'DYNAMIC_WORKFLOW_AGENT_OUTSIDE_STEP',
                  });
                const service = config.agentRun?.();
                if (!service)
                  throw new WorkflowLifecycleError({
                    message: 'Agent runs are unavailable in this session.',
                    code: 'DYNAMIC_WORKFLOW_AGENT_UNAVAILABLE',
                  });
                const sessionId = config.sessionId;
                let runId: string | undefined;
                const result = await service.run(value, {
                  requireCodeMode: true,
                  signal,
                  onStarted: (id, promptHash) => {
                    runId = id;
                    tracker.inlineRun({ sessionId, runId: id, status: 'running', promptHash, session: true });
                  },
                });
                if (runId !== undefined) tracker.inlineRun({ sessionId, runId, status: result.status, session: true });
                return { ...result };
              },
              async resume(value: unknown, settings?: unknown) {
                assert();
                if (recordEntry || ordinal)
                  throw new WorkflowLifecycleError({
                    message: 'Arm resume before starting any workflow roots.',
                    code: 'DYNAMIC_WORKFLOW_RESUME_AFTER_START',
                  });
                if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]+$/u.test(value))
                  throw new WorkflowConfigurationError({
                    message: 'Invalid dynamic workflow record id.',
                    code: 'DYNAMIC_WORKFLOW_INVALID_RECORD_ID',
                  });
                const retryUncertain =
                  settings !== undefined && options(settings, ['retryUncertain'], 'resume').retryUncertain === true;
                const opened = store();
                if (!config.runtime || !opened)
                  throw new WorkflowLifecycleError({
                    message: 'Dynamic workflow storage is unavailable.',
                    code: 'DYNAMIC_WORKFLOW_STORAGE_UNAVAILABLE',
                  });
                const runtime = config.runtime;
                return runTracker(
                  'tracker_resume',
                  Effect.gen(function* () {
                    const saved = yield* workflowPromise(() => opened.readDynamicRun(value));
                    const entry =
                      saved &&
                      saved.authorityId === dynamicAuthority(runtime) &&
                      saved.ownerSessionId === config.sessionId &&
                      RESUMABLE_STATUSES.includes(saved.status)
                        ? toRecordEntry(saved)
                        : undefined;
                    if (!entry)
                      throw new WorkflowRecoveryError({
                        message: 'Dynamic workflow record is not resumable.',
                        code: 'DYNAMIC_WORKFLOW_NOT_RESUMABLE',
                      });
                    // The script run after resume may differ from the saved source; outputs replay by root and step path.
                    replay = new Map();
                    uncertain = new Set();
                    const agents = new Map<string, SavedAgent>();
                    for (const step of yield* workflowPromise(() => opened.listDynamicSteps(value))) {
                      if (step.kind === 'agent') {
                        if (
                          step.state === 'completed' &&
                          typeof step.result === 'string' &&
                          step.promptHash !== undefined
                        )
                          agents.set(agentMapKey(step), { runId: step.result, promptHash: step.promptHash });
                      } else if (step.state === 'completed') replay.set(stepKey(step.ordinal, step.path), step.result);
                      // The caller has checked the effect and asked to run it again.
                      else if (retryUncertain) yield* workflowPromise(() => opened.discardDynamicStep(step));
                      else uncertain.add(stepKey(step.ordinal, step.path));
                    }
                    savedAgents.set(value, agents);
                    attachRecord(entry);
                    return { specifier: yield* exportSource(entry) };
                  }),
                );
              },
              get z() {
                assert();
                return loadFactories().z;
              },
              createStep(value: unknown) {
                assert();
                const def = options(
                  value,
                  ['id', 'description', 'inputSchema', 'outputSchema', 'execute'],
                  'createStep',
                );
                const id = label(def.id);
                validateDefinition(def);
                if (typeof def.execute !== 'function')
                  throw new WorkflowConfigurationError({
                    message: 'createStep.execute must be a function.',
                    code: 'DYNAMIC_WORKFLOW_INVALID_EXECUTE',
                  });
                const callback = def.execute as (params: Record<string, unknown>) => unknown;
                const shape: DynamicWorkflowShape = { key: key(), label: id, kind: 'step', children: [] };
                const raw = loadFactories().createStep({
                  ...def,
                  id,
                  execute: async (params: Record<string, unknown>) => {
                    assert();
                    const execution = runContext.getStore();
                    const position =
                      execution && directSteps(execution.shape).find((candidate) => origin(candidate) === shape.key);
                    const phase = execution?.item.phases.find((phase) => phase.key === position?.key);
                    if (!execution || !phase)
                      throw new WorkflowLifecycleError({
                        message: 'Tracked step has no execution context.',
                        code: 'DYNAMIC_WORKFLOW_NO_STEP_CONTEXT',
                      });
                    phase.executionStatus = phase.status = 'running';
                    phase.startedAt = now();
                    execution.item.status = 'running';
                    publish(recordOfExecution(execution));
                    const owner = { execution, phase };
                    activePhases.add(owner);
                    const operationSignal = callbackSignal(signal, params);
                    // The driver can report cancellation before the Effect bridge unwinds.
                    const markStopped = () => intentionalStops.add(phase);
                    if (operationSignal.aborted) markStopped();
                    else operationSignal.addEventListener('abort', markStopped, { once: true });
                    return context.run(owner, async () => {
                      try {
                        return await runTracker(
                          'tracker_step',
                          executePhase(owner, id, () => callback(callbackParameters(params)), operationSignal),
                        );
                      } catch (error) {
                        if (operationSignal.aborted || closed || disposed) intentionalStops.add(phase);
                        phase.executionStatus = 'failed';
                        phase.error = errorText(error);
                        throw asError(error);
                      } finally {
                        operationSignal.removeEventListener('abort', markStopped);
                        activePhases.delete(owner);
                        phase.finishedAt = now();
                        update(owner);
                        await flush();
                      }
                    });
                  },
                });
                const handle = Object.freeze({ id });
                definitions.set(handle, { raw, shape });
                return handle;
              },
              createWorkflow(value: unknown) {
                assert();
                const def = options(value, ['id', 'description', 'inputSchema', 'outputSchema'], 'createWorkflow');
                const id = label(def.id);
                validateDefinition(def);
                const raw = loadFactories().createWorkflow({ ...def, id });
                const definition: Definition = {
                  raw,
                  shape: { key: key(), kind: 'sequence', label: id, children: [] },
                  workflow: { raw, committed: false, foreach: new Map(), nested: new Map() },
                };
                const workflow = definition.workflow!;
                const rawCreateRun = raw.createRun.bind(raw);
                raw.createRun = async (createOptions: Record<string, unknown> = {}) => {
                  assert();
                  const rawRun = await rawCreateRun(createOptions);
                  const parent = createOptions.parentWorkflow as
                    | { runId: string; stepId: string; foreachIndex?: number }
                    | undefined;
                  let execution: Execution | undefined;
                  if (parent) {
                    const ancestor = runContext.getStore();
                    if (!ancestor)
                      throw new WorkflowReferenceError({
                        message: 'Nested workflow has no tracked parent.',
                        code: 'DYNAMIC_WORKFLOW_NO_PARENT',
                      });
                    const authoredForeach = ancestor.definition.workflow?.foreach.get(parent.stepId);
                    const foreachShape = authoredForeach && findShape(ancestor.shape, authoredForeach);
                    if (foreachShape) {
                      if (!Number.isSafeInteger(parent.foreachIndex) || parent.foreachIndex! < 0)
                        throw new WorkflowConfigurationError({
                          message: 'Nested foreach did not provide a stable item index.',
                          code: 'DYNAMIC_WORKFLOW_INVALID_FOREACH_INDEX',
                        });
                      const group = ancestor.root.groups.find(
                        (group) => group.key === `${ancestor.item.key}/${foreachShape.key}`,
                      );
                      if (!group)
                        throw new WorkflowReferenceError({
                          message: 'Nested foreach has no observed group.',
                          code: 'DYNAMIC_WORKFLOW_NO_FOREACH_GROUP',
                        });
                      const item = group.items[parent.foreachIndex!];
                      if (!item)
                        throw new WorkflowReferenceError({
                          message: 'Nested foreach item is outside its observed input.',
                          code: 'DYNAMIC_WORKFLOW_FOREACH_OUT_OF_RANGE',
                        });
                      execution = {
                        root: ancestor.root,
                        ordinal: ancestor.ordinal,
                        path: [...ancestor.path, { workflowId: id }, { foreachIndex: parent.foreachIndex! }],
                        item,
                        definition,
                        boundaryErrors: ancestor.boundaryErrors,
                        shape: foreachShape.children[0]!,
                      };
                    } else {
                      const authored = ancestor.definition.workflow?.nested.get(parent.stepId);
                      const position = authored && findShape(ancestor.shape, authored);
                      if (!position)
                        throw new WorkflowReferenceError({
                          message: 'Nested workflow has no tracked graph position.',
                          code: 'DYNAMIC_WORKFLOW_NO_GRAPH_POSITION',
                        });
                      execution = {
                        ...ancestor,
                        definition,
                        shape: position,
                        path: [...ancestor.path, { workflowId: id }],
                      };
                    }
                  }
                  const start = rawRun.start.bind(rawRun);
                  const cancel = rawRun.cancel.bind(rawRun);
                  let started = false;
                  let cancelled = false;
                  const cancelTracked = async () => {
                    cancelled = true;
                    return await cancel();
                  };
                  rawRun.cancel = cancelTracked;
                  const executeStart = async (startOptions: Record<string, unknown>) => {
                    assert();
                    if (started)
                      throw new WorkflowLifecycleError({
                        message: 'Tracked runs can only start once.',
                        code: 'DYNAMIC_WORKFLOW_ALREADY_STARTED',
                      });
                    started = true;
                    if (!parent) {
                      const rootOrdinal = ordinal++;
                      await runTracker(
                        'tracker_root_start',
                        rootStartSemaphore.withPermits(1)(
                          workflowPromise(async () => {
                            const input = json(startOptions.inputData);
                            if (replay) {
                              const saved = recordEntry!.record.roots[rootOrdinal];
                              if (
                                !saved ||
                                saved.workflowId !== id ||
                                saved.ordinal !== rootOrdinal ||
                                input === undefined ||
                                saved.inputHash !== sha256(input)
                              )
                                throw new WorkflowRecoveryError({
                                  message: 'Dynamic workflow root mismatch (workflowId, ordinal or input).',
                                  code: 'DYNAMIC_WORKFLOW_ROOT_MISMATCH',
                                });
                            } else if (!recordEntry && config.runtime && store() && run.source !== undefined) {
                              const recordId = crypto.randomUUID();
                              const sourceHash = sha256(run.source);
                              await requireStore().createDynamicRun({
                                recordId,
                                authorityId: dynamicAuthority(config.runtime),
                                ownerSessionId: config.sessionId,
                                source: run.source,
                                sourceHash,
                                state: { roots: [], runs: [] },
                                revision,
                              });
                              recordEntry = {
                                recordId,
                                source: run.source,
                                record: {
                                  sessionId: config.sessionId,
                                  sourceHash,
                                  status: 'running',
                                  roots: [],
                                  revision,
                                },
                              };
                              attachRecord(recordEntry);
                            }
                            if (recordEntry) {
                              if (!replay)
                                recordEntry.record.roots[rootOrdinal] = {
                                  workflowId: id,
                                  ordinal: rootOrdinal,
                                  inputHash: input === undefined ? '' : sha256(input),
                                  status: 'running',
                                };
                              recordEntry.record.roots[rootOrdinal]!.status = 'running';
                              recordEntry.record.status = 'running';
                            }
                            const item = makeItem(definition, 0);
                            item.label = id;
                            const root: DynamicWorkflowRun = {
                              key: rawRun.runId,
                              workflowId: id,
                              label: id,
                              status: 'running',
                              executionStatus: 'running',
                              startedAt: now(),
                              shape: structuredClone(definition.shape),
                              groups: [
                                { key: key(), label: id, total: 1, counts: counts(), truncated: false, items: [item] },
                              ],
                            };
                            // Foreach-only roots do not need an empty synthetic row.
                            if (!item.phases.length) root.groups = [];
                            roots.push(root);
                            execution = {
                              root,
                              ordinal: rootOrdinal,
                              path: [{ workflowId: id }],
                              item,
                              definition,
                              boundaryErrors: [],
                              shape: definition.shape,
                            };
                            if (recordEntry) {
                              recordEntry.record.roots[rootOrdinal]!.runKey = root.key;
                              recordByRootKey.set(root.key, recordEntry);
                            }
                            execution.item.status = 'running';
                            publish(recordEntry);
                          }),
                        ),
                      );
                    }
                    if (!execution)
                      throw new WorkflowLifecycleError({
                        message: 'Tracked run has no execution context.',
                        code: 'DYNAMIC_WORKFLOW_NO_RUN_CONTEXT',
                      });
                    execution.item.status = 'running';
                    pendingCancels.add(cancelTracked);
                    activeCancels.add(cancelTracked);
                    let reported = false;
                    try {
                      if (!parent && recordEntry) await flush();
                      assert();
                      const result = await runContext.run(execution, () => start(startOptions));
                      const outcome =
                        cancelled || signal.aborted || closed || disposed ? 'stopped' : status(result.status);
                      if (result.error) execution.root.error = errorText(result.error);
                      reconcile(execution, result);
                      terminal(execution, outcome, !parent, status(result.status));
                      reported = true;
                      if (execution.boundaryErrors.length)
                        throw new WorkflowExecutionError({
                          message: execution.boundaryErrors[0]!,
                          code: 'DYNAMIC_WORKFLOW_BOUNDARY_ERROR',
                        });
                      return result;
                    } catch (error) {
                      if (!reported) {
                        execution.root.error = errorText(error);
                        terminal(
                          execution,
                          cancelled || signal.aborted || closed || disposed ? 'stopped' : 'failed',
                          !parent,
                        );
                      }
                      throw asError(error);
                    } finally {
                      pendingCancels.delete(cancelTracked);
                      activeCancels.delete(cancelTracked);
                      if (!parent) await finishRecord(execution, cancelled || signal.aborted || closed || disposed);
                    }
                  };
                  rawRun.start = (startOptions) => {
                    const started = executeStart(startOptions);
                    pendingStarts.add(started);
                    activeStarts.add(started);
                    const settled = () => {
                      pendingStarts.delete(started);
                      activeStarts.delete(started);
                    };
                    void started.then(settled, settled);
                    return started;
                  };
                  return rawRun;
                };
                const ids = new Set<string>();
                const claim = (targets: Definition[]) => {
                  const next = new Set<string>();
                  for (const target of targets) {
                    if (ids.has(target.raw.id) || next.has(target.raw.id) || target.raw.id === id)
                      throw new WorkflowConfigurationError({
                        message: 'Use distinct step ids within a tracked workflow.',
                        code: 'DYNAMIC_WORKFLOW_DUPLICATE_STEP_ID',
                      });
                    next.add(target.raw.id);
                  }
                  for (const value of next) ids.add(value);
                  for (const target of targets) if (target.workflow) workflow.nested.set(target.raw.id, target.shape);
                };
                const mutable = () => {
                  assert();
                  if (workflow.committed)
                    throw new WorkflowLifecycleError({
                      message: 'Tracked workflow is already committed.',
                      code: 'DYNAMIC_WORKFLOW_ALREADY_COMMITTED',
                    });
                };
                const add = (kind: 'parallel' | 'branch', targets: Definition[]) => {
                  definition.shape.children.push({
                    key: key(),
                    label: kind,
                    kind,
                    children: targets.map((target) => occurrence(target.shape)),
                  });
                };
                const handle = Object.freeze({
                  id,
                  // Mastra intentionally names its fluent composition method then, not a Promise continuation.
                  // oxlint-disable-next-line unicorn/no-thenable
                  then(value: unknown) {
                    mutable();
                    const target = definitionFor(value);
                    claim([target]);
                    raw.then(target.raw);
                    definition.shape.children.push(occurrence(target.shape));
                    return handle;
                  },
                  parallel(values: unknown) {
                    mutable();
                    if (!Array.isArray(values) || !values.length)
                      throw new WorkflowConfigurationError({
                        message: 'parallel requires a non-empty array of tracked steps.',
                        code: 'DYNAMIC_WORKFLOW_INVALID_PARALLEL',
                      });
                    const targets = values.map(definitionFor);
                    claim(targets);
                    raw.parallel(targets.map((target) => target.raw));
                    add('parallel', targets);
                    return handle;
                  },
                  branch(values: unknown) {
                    mutable();
                    if (!Array.isArray(values) || !values.length)
                      throw new WorkflowConfigurationError({
                        message: 'branch requires predicate/step pairs.',
                        code: 'DYNAMIC_WORKFLOW_INVALID_BRANCH',
                      });
                    const targets: Definition[] = [];
                    const pairs = values.map(
                      (pair: unknown): [(params: Record<string, unknown>) => Promise<boolean>, RawStep] => {
                        if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== 'function')
                          throw new WorkflowConfigurationError({
                            message: 'branch requires [predicate, tracked step] pairs.',
                            code: 'DYNAMIC_WORKFLOW_INVALID_BRANCH_PAIR',
                          });
                        const target = definitionFor(pair[1]);
                        targets.push(target);
                        const predicate = pair[0] as (params: Record<string, unknown>) => unknown;
                        return [
                          async (params) => {
                            assert();
                            const operationSignal = callbackSignal(signal, params);
                            try {
                              const answer = await runWorkflowBoundary(
                                invocation,
                                'branch_predicate',
                                callbackWithAbort(() => predicate(callbackParameters(params)), operationSignal),
                                { signal: operationSignal },
                              );
                              if (typeof answer !== 'boolean')
                                throw new WorkflowExecutionError({
                                  message:
                                    'Tracked branch predicates must return a boolean. Inspect exec diagnostics if a guest callback failed.',
                                  code: 'DYNAMIC_WORKFLOW_INVALID_PREDICATE_RESULT',
                                });
                              return answer;
                            } catch (error) {
                              if (operationSignal.aborted) throw asError(error);
                              const execution = runContext.getStore();
                              if (execution) {
                                const message = errorText(error);
                                execution.boundaryErrors.push(message);
                                execution.root.error = message;
                                const leaves = new Set<string>();
                                const visit = (shape: DynamicWorkflowShape): void => {
                                  if (shape.kind === 'step') leaves.add(shape.key);
                                  else shape.children.forEach(visit);
                                };
                                const position = findShape(execution.shape, target.shape);
                                if (position) visit(position);
                                for (const phase of execution.item.phases)
                                  if (leaves.has(phase.key)) {
                                    boundaryFailures.add(phase);
                                    phase.error = message;
                                  }
                              }
                              throw asError(error);
                            }
                          },
                          target.raw,
                        ];
                      },
                    );
                    claim(targets);
                    raw.branch(pairs);
                    add('branch', targets);
                    return handle;
                  },
                  foreach(value: unknown, settings: unknown) {
                    mutable();
                    const target = definitionFor(value);
                    if (!target.workflow)
                      throw new WorkflowConfigurationError({
                        message: 'foreach requires a committed tracked item workflow, not a bare step.',
                        code: 'DYNAMIC_WORKFLOW_INVALID_FOREACH_TARGET',
                      });
                    const { concurrency: requested = 1 } = options(
                      settings === undefined ? {} : settings,
                      ['concurrency'],
                      'foreach',
                    );
                    if (!Number.isSafeInteger(requested) || Number(requested) < 1)
                      throw new WorkflowConfigurationError({
                        message: 'foreach.concurrency must be a positive integer.',
                        code: 'DYNAMIC_WORKFLOW_INVALID_CONCURRENCY',
                      });
                    const concurrency = Number(requested);
                    claim([target]);
                    const shape: DynamicWorkflowShape = {
                      key: key(),
                      kind: 'foreach',
                      label: target.shape.label,
                      children: [occurrence(target.shape)],
                    };
                    raw.foreach(target.workflow.raw, {
                      concurrency: ({ inputData }) => {
                        assert();
                        const execution = runContext.getStore();
                        if (!execution || !Array.isArray(inputData))
                          throw new WorkflowConfigurationError({
                            message: 'Tracked foreach requires array input and an active run.',
                            code: 'DYNAMIC_WORKFLOW_INVALID_FOREACH_INPUT',
                          });
                        const position = findShape(execution.shape, shape);
                        if (!position)
                          throw new WorkflowReferenceError({
                            message: 'Foreach has no tracked graph position.',
                            code: 'DYNAMIC_WORKFLOW_NO_GRAPH_POSITION',
                          });
                        const group = createGroup(execution, position, inputData.length, concurrency);
                        group.items = inputData.map((_, index) => makeItem(target, index, position.children[0]));
                        publish(recordOfExecution(execution));
                        return concurrency;
                      },
                    });
                    workflow.foreach.set(target.raw.id, shape);
                    definition.shape.children.push(shape);
                    return handle;
                  },
                  commit() {
                    mutable();
                    raw.commit();
                    workflow.committed = true;
                    return handle;
                  },
                  async createRun(value?: unknown) {
                    assert();
                    if (!workflow.committed)
                      throw new WorkflowLifecycleError({
                        message: 'Commit the tracked workflow before creating a run.',
                        code: 'DYNAMIC_WORKFLOW_NOT_COMMITTED',
                      });
                    if (value !== undefined && Object.keys(options(value, [], 'createRun')).length)
                      throw new WorkflowConfigurationError({
                        message: 'createRun options are unsupported.',
                        code: 'DYNAMIC_WORKFLOW_UNSUPPORTED_RUN_OPTIONS',
                      });
                    const live = await raw.createRun();
                    return Object.freeze({
                      runId: live.runId,
                      async start(value: unknown) {
                        assert();
                        const opts = options(value, ['inputData'], 'start');
                        return live.start(opts);
                      },
                      async cancel() {
                        assert();
                        await live.cancel();
                      },
                    });
                  },
                });
                definitions.set(handle, definition);
                return handle;
              },
            };
            return members;
          },
        },
        () => {
          loadFactories();
          return loadedMastra!;
        },
        config.runtime?.environment,
      );
    },
    async dispose() {
      disposed = true;
      if (trackerScope) await runTracker('tracker_dispose', Scope.close(trackerScope, Exit.void));
      await Promise.allSettled([...activeCancels].map((cancel) => cancel()));
      await Promise.allSettled(activeStarts);
      await flush();
      children.clear();
    },
  };
  return tracker;
}

/**
 * Mounts one session's tracker: the dynamicWorkflow namespace, team.run links to the running phase,
 * and a seeded snapshot. Returns the session's teardown.
 */
export async function mountWorkflowTracker(
  mount: WorkflowTrackerMount,
  bindings?: TrackerBindings,
): Promise<() => Promise<void>> {
  let detached = false;
  const retired = () => detached || mount.signal.aborted;
  const mountInvocation = mount.runtime?.invocation ?? createUnmountedWorkflowInvocation();
  const report = (message: string) => {
    // The host can fence onNotice before the session's finalizers run. A failed notice must
    // not turn a handled recovery error into a second, unhandled rejection.
    try {
      if (mount.warn && !mount.signal.aborted) return mount.warn(message);
    } catch (error) {
      void mountInvocation.runExit(
        Effect.logWarning(`[po-workflow] Notice unavailable: ${errorText(error)} ${message}`),
      );
      return;
    }
    void mountInvocation.runExit(Effect.logWarning(`[po-workflow] ${message}`));
  };
  const warn = (message: string) => {
    if (!retired()) report(message);
  };
  const runMount = <A, E>(operation: string, effect: Effect.Effect<A, E>) =>
    runWorkflowBoundary(mountInvocation, operation, effect);
  const mountScope = bindings ? undefined : Scope.makeUnsafe();
  const open =
    bindings ?? (await runMount('tracker_mount_scope_init', makeTrackerBindings.pipe(Scope.provide(mountScope!))));
  const tracker = await createWorkflowTracker(mount, warn, open);
  const cleanups: (() => void | Promise<void>)[] = [
    () => (mountScope ? runMount('tracker_mount_dispose', Scope.close(mountScope, Exit.void)) : undefined),
    () => tracker.dispose(),
  ];
  const detach = () => {
    detached = true;
    return runCleanups(cleanups.splice(0).reverse(), 'Workflow tracker cleanup failed.');
  };
  try {
    const agent = mount.agent;
    if (agent) {
      let starting: Promise<void> | undefined;
      const stop = agent.context.session.onAdmissionReady?.(() => {
        if (starting || retired()) return;
        starting = tracker
          .start(agent.context)
          .catch((error) => warn(errorText(error)))
          .finally(() => {
            starting = undefined;
          });
      });
      if (stop) cleanups.push(stop);
    }
    cleanups.push(mount.scope.on(PO_TEAM_INLINE_RUN_EVENT, (event) => tracker.inlineRun(event)));
    // An undefined answer passes the query on, meaning no earlier run to resume.
    cleanups.push(
      mount.scope.answer(PO_TEAM_INLINE_RESUME_QUERY, ({ sessionId, promptHash }) =>
        tracker.previousInlineRun(sessionId, promptHash),
      ),
    );
    cleanups.push(
      mount.scope.follow(PO_CODEMODE_CONTRACT, (codemode) => {
        const binding = open();
        const signal = AbortSignal.any([mount.signal, binding.signal]);
        const registration = codemode.register('@agimon-ai/po-workflow', tracker.namespace(signal));
        return () => {
          binding.close();
          registration.dispose();
        };
      }),
    );
    mount.publish?.(tracker.snapshot());
    return detach;
  } catch (error) {
    await detach().catch((failure) => report(errorText(failure)));
    throw error;
  }
}
