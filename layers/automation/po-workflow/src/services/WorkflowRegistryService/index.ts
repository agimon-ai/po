import { getOrThrow, writeFileAtomic } from '@agimon-ai/po-core/platform';
import { sha256 } from '@agimon-ai/po-core/runtimeIdentity';
/**
 * WorkflowRegistryService
 *
 * DESIGN PATTERNS:
 * - Service pattern for business logic encapsulation
 * - Single responsibility principle
 *
 * CODING STANDARDS:
 * - Use async/await for asynchronous operations
 * - Throw descriptive errors for error cases
 * - Keep methods focused and well-named
 *
 * AVOID:
 * - Mixing concerns (keep focused on single domain)
 * - Direct tool implementation (services should be tool-agnostic)
 */
import type { PoWorkflowRunRef, PoWorkflowSettlementOutcome } from '@agimon-ai/po-core/workflow';
import { Schema as S } from 'effect';
import { Deferred, Effect, Exit, Fiber, FiberMap, Layer, Ref, Schedule } from 'effect';

import { DEFAULT_WORKFLOW_HOME } from '../../constants/workflow';
import { InvalidWorkflowRunRecordError } from '../../dataTypes/InvalidWorkflowRunRecordError';
import { workflowBoundaryCause } from '../../dataTypes/workflowBoundaryFailure';
import { WorkflowConfigurationError } from '../../dataTypes/WorkflowConfigurationError';
import { errnoCode } from '../../dataTypes/workflowPlatform';
import { WorkflowRecoveryError } from '../../dataTypes/WorkflowRecoveryError';
import { WorkflowReferenceError } from '../../dataTypes/WorkflowReferenceError';
import { WorkflowRegistryError } from '../../dataTypes/WorkflowRegistryError';
import { WorkflowRunConflictError } from '../../dataTypes/WorkflowRunConflictError';
import { WorkflowStoreError } from '../../dataTypes/WorkflowStoreError';
import { type ChildLead, ChildLeadSchema, parseChildLead } from '../../schemas/workflowChildren';
import {
  WorkflowAdmissionIntentSchema,
  WorkflowRepairRecordSchema,
  WorkflowRunRecordSchema,
} from '../../schemas/workflowEngine';
import type {
  WorkflowAdmissionIntent,
  WorkflowAdmissionMetadata,
  RunDirectory,
  WorkflowExecutionCursor,
  WorkflowExecutionState,
  WorkflowLauncherMetadata,
  WorkflowOutcome,
  WorkflowProgressEvent,
  WorkflowRepairableFile,
  WorkflowRepairRecord,
  WorkflowRunHandle,
  WorkflowRunRecord,
  WorkflowRunWait,
  WorkflowStage,
  Workflow,
} from '../../schemas/workflowEngine';
import { workflowRunLauncher, workflowRunOwner } from '../piToolBridge';
import { workflowHomeOwner } from '../workflowArtifacts';
import { WorkflowContentService } from '../workflowContent';
import { dirname, resolve, path as hostPath } from '../workflowHost/path';
import type { WorkflowHostOwner } from '../workflowHost/type';
import { runWorkflowBoundary } from '../workflowInvocation';
import {
  WorkflowRegistry,
  WorkflowRegistryCoordinator,
  WorkflowRuntimeEnv,
  type WorkflowControlWatch,
  type WorkflowRegistryCoordinatorShape,
} from '../workflowLayers';
import {
  WorkflowProgressService,
  readWorkflowProgress,
  readWorkflowProgressFrom,
  type WorkflowProgressCursor,
  type WorkflowProgressTail,
} from '../WorkflowProgressService';
import { createUnmountedWorkflowInvocation, workflowPromise } from '../workflowRuntime';
import { createKeyedSemaphore } from '../workflowRuntime/concurrency';
import type { WorkflowRuntimeContext } from '../workflowRuntime/type';
import { owedSettlement } from '../workflowSettlement';
import type {
  AdmitAttemptInput,
  AdmitAttemptResult,
  RecordOutcomeResult,
  WorkflowAttempt,
  WorkflowClaim,
  WorkflowOutcome as WorkflowStepOutcome,
  WorkflowEventInput,
  WorkflowFence,
  WorkflowJsonObject,
  WorkflowLeadRecord,
  WorkflowRun,
  WorkflowRunLifecycle,
  WorkflowStorePort,
} from '../workflowStore/type';

const DEFAULT_WORKSPACE = 'default';
const RUNNING_STAGE: WorkflowStage = 'running';
const COMPLETED_STAGE: WorkflowStage = 'completed';
const ERROR_STAGE: WorkflowStage = 'error';
const WORKSPACES_DIRNAME = 'workspaces';
/** Every generation of a run key shares one content root; the database, not the folder, holds its stage. */
const RUNS_DIRNAME = 'runs';
/** A session-owned run's content lives in the session artifact folder, beside the registry home. */
const ARTIFACT_RUNS_DIRNAME = 'workflows';
const RUN_RECORD_FILENAME = 'run.json';
const CONTEXT_FILENAME = 'context.md';
const CHANGELOG_FILENAME = 'changelog.md';
const FIX_FILENAME = 'fix.md';
const PROCEED_FILENAME = 'proceed.md';
const STOP_REQUEST_FILENAME = 'stop-request.json';
const PAUSE_REQUEST_FILENAME = 'pause-request.json';
const FINALIZING_FILENAME = 'finalizing.json';
const ISSUES_DIRNAME = 'issues';
const REPAIR_FILENAME = 'repair.json';
const RECOVERY_CLAIM_FILENAME = 'recovery-claim.json';
const RECOVERY_ADOPTION_FILENAME = 'recovery-adoption.json';
const FALLBACK_RUN_KEY = 'workflow-run';
const SLUG_SEPARATOR = '-';
const INTERRUPTED_EXIT_CODE = 130;
const STALE_RUNNING_ERROR_PREFIX = 'Workflow process is no longer running';
const DEFAULT_LIST_RUNS_PAGE = 1;
const DEFAULT_LIST_RUNS_PAGE_SIZE = 20;
const DEFAULT_RECOVERY_CLAIM_TTL_MS = 5 * 60 * 1000;
/** Run admissions the registry makes itself; launcher admissions live under the launcher's session. */
const REGISTRY_LAUNCHER = 'po-workflow/registry';
const RECOVERY_PURPOSE = 'recovery';
const MAX_REVISION_RETRIES = 50;
const CONTROL_POLL_MS = 250;

export interface WorkflowRegistryCreateRunInput {
  activeRepairId?: string;
  admission?: WorkflowAdmissionMetadata;
  allocation?: WorkflowRunRecord['allocation'];
  configuration?: WorkflowRunRecord['configuration'];
  continueOnError?: boolean;
  displayName: string;
  dryRun: boolean;
  env?: Record<string, string>;
  /** Nonsecret session environment fence captured at run admission. */
  environmentBinding?: WorkflowRunRecord['environmentBinding'];
  job?: string;
  inputs?: Record<string, string>;
  launcher?: WorkflowLauncherMetadata;
  /** Running workflows the workspace admits; counted in the admission transaction. */
  maxActive?: number;
  prompt?: string;
  pid?: number;
  /** Required capability when promoting a terminal error run for recovery. */
  recoveryClaimId?: string;
  /** Exact generation recovery reconstructed after adopting the claim. */
  recoveryPreviousRunId?: string;
  /** Chosen recoveries of this run key so far, including the one creating this generation. */
  recoveries?: number;
  runner?: string;
  command?: string;
  choice?: string;
  selectionWarnings?: WorkflowRunRecord['selectionWarnings'];
  /** Po profile name only; its secrets never reach the run record. */
  profile?: string;
  /** Team pinned for the run's role-bound jobs. */
  team?: string;
  /** Bindings an earlier generation admitted, kept so a recovery revalidates them instead of re-resolving. */
  identities?: WorkflowRunRecord['identities'];
  runDirectory?: RunDirectory;
  secretFile?: string;
  workflowPath: string;
  workflowId?: string;
  workflowName?: string;
  workflowDescription?: string;
  workflowWorkspace?: string;
  workspace?: string;
}

/** Bind launch inputs, not mutable progress, receipts or recovery metadata. */
export function workflowLaunchFingerprint(input: WorkflowRegistryCreateRunInput): string {
  const {
    configuration,
    workspace,
    workflowPath,
    job,
    runner,
    command,
    choice,
    profile,
    team,
    allocation,
    inputs,
    env,
    prompt,
    secretFile,
    continueOnError,
    dryRun,
  } = input;
  // The registry schema reorders the configuration wrapper, but job and step order inside it matters.
  return sha256(
    JSON.stringify({
      version: 1,
      definition: configuration?.workflow,
      revision: configuration?.revision,
      requireCodeMode: configuration?.requireCodeMode,
      workspace,
      workflowPath,
      job,
      runner,
      command,
      choice,
      profile,
      team,
      allocation,
      inputs,
      env,
      prompt,
      secretFile,
      continueOnError,
      dryRun,
    }),
  );
}

export interface WorkflowRegistryFinalizeRunInput {
  errorMessage?: string;
  exitCode?: number;
  failedJob?: string;
  failureReason?: string;
  fixLoopCycle?: number;
  outcome?: WorkflowOutcome;
  stage: Exclude<WorkflowStage, 'running'>;
  /** Where an interrupted run waits on the person's approval. */
  wait?: WorkflowRunWait;
}

export interface WorkflowRegistryRepairStateInput {
  activeRepairId?: string | null;
  fixLoopCycle?: number;
}

export interface WorkflowRegistryListRunsPageInput {
  page?: number;
  pageSize?: number;
  workspace?: string;
  /**
   * Applied before pagination, so `total`, `totalPages`, and `hasNextPage`
   * describe the filtered set rather than the whole registry.
   */
  filter?: (record: WorkflowRunRecord) => boolean;
}

export interface WorkflowRegistryListRunsPage {
  hasNextPage: boolean;
  hasPreviousPage: boolean;
  items: WorkflowRunRecord[];
  page: number;
  pageSize: number;
  total: number;
  totalPages: number;
}

export interface WorkflowStopRequest {
  reason?: string;
  requestedAt: string;
  runId: string;
  schemaVersion: 1;
}

export interface WorkflowPauseRequest {
  action: 'pause';
  schemaVersion: 1;
  reason?: string;
  requestId: string;
  requestedAt: string;
  revision: number;
  runId: string;
}

export interface WorkflowResumeRequest {
  action: 'resume';
  schemaVersion: 1;
  requestId: string;
  requestedAt: string;
  revision: number;
  runId: string;
}

export interface WorkflowRecoveryClaim {
  claimId: string;
  claimedAt: string;
  runId?: string;
  ownerSessionId?: string;
  pid?: number;
  hostOwner?: WorkflowHostOwner;
}

/** A run as the database holds it, rendered as the files a repair names, readable even when its record is not. */
export interface WorkflowRunState {
  stage: WorkflowStage;
  runDir: string;
  /** Hash of every rendered state file; a repair must quote it, so it cannot apply to a changed run. */
  revision: string;
  files: Record<string, string>;
  record?: WorkflowRunRecord;
  recordError?: string;
  pidAlive?: boolean;
}

export interface WorkflowRunRepairInput {
  workspace: string;
  runKey: string;
  stage: WorkflowStage;
  revision: string;
  reason: string;
  /** A full replacement run record; its stage may move the run to error or completed, never to running. */
  record?: unknown;
  /** New fix.md content, or null to remove it. */
  fix?: string | null;
  remove?: readonly WorkflowRepairableFile[];
}

/** A Help mode budget repair of a failed run; the caller has already checked that Help mode is on. */
export interface WorkflowRunHelpRepairInput {
  workspace: string;
  runKey: string;
  stage: 'error';
  revision: string;
  reason: string;
  fixLoopCycle?: number;
  /** Spent continuations per lead job, written to that lead's stored state. */
  continuations?: Readonly<Record<string, number>>;
  /** Move every touched lead, or every lead when none is named, to the record's revision. */
  recomputeRevision?: boolean;
}

/** The engine state one run row carries. Only this service reads or writes its shape. */
interface RegistryState {
  record: WorkflowRunRecord;
  stop?: WorkflowStopRequest;
  pause?: WorkflowPauseRequest | WorkflowResumeRequest;
  finalizing?: { at: string; runId: string };
  /** Kept at terminal state, so deleting the content root keeps the run's history. */
  archivedProgress?: WorkflowProgressEvent[];
}

interface Mutation<T> {
  state?: RegistryState;
  event?: WorkflowEventInput;
  result: T;
}

/** Options for constructing {@link WorkflowRegistryService} without setter-based dependency injection. */
export interface WorkflowRegistryServiceOptions {
  readonly allocationAdmission?: (record: WorkflowRunRecord) => Promise<void>;
  readonly coordinator?: WorkflowRegistryCoordinatorShape;
}

const SCOPED_COORDINATOR = Symbol('WorkflowRegistryCoordinatorScoped');

interface WorkflowRegistryRevisionRef {
  readonly get: Effect.Effect<number | undefined>;
  readonly set: (revision: number | undefined) => Effect.Effect<void>;
}

interface WorkflowRegistryScopedBinding {
  readonly isClosed: () => boolean;
  readonly keyFor: (store: WorkflowStorePort, runId: string) => string;
  readonly readRevision: (store: WorkflowStorePort, runId: string) => Effect.Effect<number | undefined>;
  readonly writeRevision: (
    store: WorkflowStorePort,
    runId: string,
    revision: number | undefined,
  ) => Effect.Effect<void>;
  readonly deleteRevisionSync: (store: WorkflowStorePort, runId: string) => void;
  readonly startScopedPoll: <E, R>(
    store: WorkflowStorePort,
    runId: string,
    poll: (revisionRef: WorkflowRegistryRevisionRef) => Effect.Effect<void, E, R>,
  ) => Effect.Effect<Fiber.Fiber<void, E>, never, R>;
  readonly stopScopedPoll: (store: WorkflowStorePort, runId: string) => Effect.Effect<void>;
}

type ScopedCoordinatorShape = WorkflowRegistryCoordinatorShape & {
  readonly [SCOPED_COORDINATOR]?: WorkflowRegistryScopedBinding;
};

interface CoordinatorCallbacks {
  readonly isClosed?: () => boolean;
  readonly onIdle?: (store: WorkflowStorePort, runId: string) => void;
}

function readScopedCoordinator(
  coordinator: WorkflowRegistryCoordinatorShape,
): WorkflowRegistryScopedBinding | undefined {
  return (coordinator as ScopedCoordinatorShape)[SCOPED_COORDINATOR];
}

/** Control listeners per store and run, so a write by any registry instance wakes every waiter. */
function buildWorkflowRegistryCoordinator(
  byStore = new WeakMap<WorkflowStorePort, Map<string, WorkflowControlWatch>>(),
  callbacks?: CoordinatorCallbacks,
): WorkflowRegistryCoordinatorShape {
  return {
    byStore,
    subscribe(store, runId, listener, owner, startPoll) {
      if (callbacks?.isClosed?.()) return () => {};
      let byRun = byStore.get(store);
      if (!byRun) {
        byRun = new Map();
        byStore.set(store, byRun);
      }
      let watch = byRun.get(runId);
      if (!watch) {
        watch = { listeners: new Map() };
        byRun.set(runId, watch);
      }
      // Each registration has an independent lifetime, even for identical callbacks.
      const wake = () => listener();
      watch.listeners.set(wake, owner);
      if (runId !== ANY_RUN && !watch.poll) watch.poll = startPoll(watch, byRun);
      return () => {
        if (!watch.listeners.delete(wake) || watch.listeners.size) return;
        byRun.delete(runId);
        if (byRun.size === 0) byStore.delete(store);
        watch.poll?.stop();
        callbacks?.onIdle?.(store, runId);
      };
    },
    getListeners(store, runId) {
      const byRun = byStore.get(store);
      return [...(byRun?.get(runId)?.listeners.keys() ?? []), ...(byRun?.get(ANY_RUN)?.listeners.keys() ?? [])];
    },
  };
}

/** Standalone coordinator for unmounted tests and direct registry construction. */
export function createWorkflowRegistryCoordinator(): WorkflowRegistryCoordinatorShape {
  return buildWorkflowRegistryCoordinator();
}

/** Scoped coordinator backed by FiberMap and Ref so poll fibers and revisions close with their host scope. */
export const makeWorkflowRegistryCoordinator = Effect.gen(function* () {
  const fibers = yield* FiberMap.make<string>();
  const revisions = yield* Ref.make<ReadonlyMap<string, number>>(new Map());
  const byStore = new WeakMap<WorkflowStorePort, Map<string, WorkflowControlWatch>>();
  const storeIds = new WeakMap<WorkflowStorePort, number>();
  let nextStoreId = 1;
  let closed = false;
  const runScoped = yield* FiberMap.runtime(fibers)<never>();
  const keyFor = (store: WorkflowStorePort, runId: string): string => {
    let id = storeIds.get(store);
    if (id === undefined) {
      id = nextStoreId++;
      storeIds.set(store, id);
    }
    return `${id}:${runId}`;
  };
  const readRevision = (store: WorkflowStorePort, runId: string) =>
    Ref.get(revisions).pipe(Effect.map((map) => map.get(keyFor(store, runId))));
  const writeRevision = (store: WorkflowStorePort, runId: string, revision: number | undefined) =>
    Ref.update(revisions, (map) => {
      const key = keyFor(store, runId);
      if (revision === undefined && !map.has(key)) return map;
      const next = new Map(map);
      if (revision === undefined) next.delete(key);
      else next.set(key, revision);
      return next;
    });
  const deleteRevisionSync = (store: WorkflowStorePort, runId: string) => {
    if (closed) return;
    const key = keyFor(store, runId);
    if (!Ref.getUnsafe(revisions).has(key)) return;
    runScoped(
      key,
      Ref.update(revisions, (map) => {
        if (!map.has(key)) return map;
        const next = new Map(map);
        next.delete(key);
        return next;
      }),
    );
  };
  const startScopedPoll = <E, R>(
    store: WorkflowStorePort,
    runId: string,
    poll: (revisionRef: WorkflowRegistryRevisionRef) => Effect.Effect<void, E, R>,
  ) =>
    FiberMap.run(
      fibers,
      keyFor(store, runId),
      poll({
        get: readRevision(store, runId),
        set: (revision) => writeRevision(store, runId, revision),
      }),
    );
  const stopScopedPoll = (store: WorkflowStorePort, runId: string) =>
    FiberMap.remove(fibers, keyFor(store, runId)).pipe(Effect.andThen(writeRevision(store, runId, undefined)));
  const scopedBinding: WorkflowRegistryScopedBinding = {
    isClosed: () => closed,
    keyFor,
    readRevision,
    writeRevision,
    deleteRevisionSync,
    startScopedPoll,
    stopScopedPoll,
  };
  const coordinator: ScopedCoordinatorShape = {
    ...buildWorkflowRegistryCoordinator(byStore, {
      isClosed: () => closed,
      onIdle: deleteRevisionSync,
    }),
    [SCOPED_COORDINATOR]: scopedBinding,
  };
  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      closed = true;
      yield* FiberMap.clear(fibers);
      yield* Ref.set(revisions, new Map());
    }),
  );
  return { coordinator, fibers, revisions, keyFor, readRevision, writeRevision, startScopedPoll, stopScopedPoll };
});

/** Layer providing a scoped {@link WorkflowRegistryCoordinator}. */
export const WorkflowRegistryCoordinatorLayer = Layer.effect(
  WorkflowRegistryCoordinator,
  makeWorkflowRegistryCoordinator.pipe(Effect.map(({ coordinator }) => coordinator)),
);

/** Build a Layer providing {@link WorkflowRegistry} wired to {@link WorkflowRuntimeEnv} and {@link WorkflowRegistryCoordinator}. */
export const makeWorkflowRegistryLayer = (
  options?: Omit<WorkflowRegistryServiceOptions, 'coordinator'> & {
    readonly homeDir?: string;
    readonly recoveryClaimTtlMs?: number;
  },
): Layer.Layer<WorkflowRegistry, never, WorkflowRuntimeEnv | WorkflowRegistryCoordinator> =>
  Layer.effect(
    WorkflowRegistry,
    Effect.gen(function* () {
      const runtime = yield* WorkflowRuntimeEnv;
      const coordinator = yield* WorkflowRegistryCoordinator;
      return new WorkflowRegistryService(runtime, options?.homeDir, options?.recoveryClaimTtlMs, {
        allocationAdmission: options?.allocationAdmission,
        coordinator,
      });
    }),
  );

/** Default Layer providing {@link WorkflowRegistry} wired to {@link WorkflowRuntimeEnv} and {@link WorkflowRegistryCoordinator}. */
export const WorkflowRegistryLayer = makeWorkflowRegistryLayer();

/** The listener key for every run, which no run ID can collide with. */
const ANY_RUN = '*';

/** Whether a person asked this generation to stop. The run row is the only stop authority. */
export function workflowStopRequested(run: WorkflowRun): boolean {
  const stop = (run.state as Partial<RegistryState>).stop;
  return stop?.schemaVersion === 1 && stop.runId === run.runId;
}

function lifecycleOf(record: WorkflowRunRecord): WorkflowRunLifecycle {
  if (record.stage === RUNNING_STAGE) return 'running';
  return record.stage === COMPLETED_STAGE ? 'completed' : 'failed';
}

function isRevisionConflict(error: unknown): boolean {
  return error instanceof WorkflowStoreError && error.code === 'WORKFLOW_STORE_REVISION_CONFLICT';
}

/**
 * Database-backed registry for workflow runs. Run state, controls, recovery claims and
 * admissions live in the workflow store; the run directory is only the run's content root.
 */
export class WorkflowRegistryService {
  readonly writeCoordinator = createKeyedSemaphore<string>();
  private readonly homeDir: string;
  /** The trusted execution authority every row of this registry belongs to. */
  readonly authorityId: string;
  private readonly allocationAdmission?: (record: WorkflowRunRecord) => Promise<void>;
  private readonly coordinator: WorkflowRegistryCoordinatorShape;

  constructor(
    readonly runtime: WorkflowRuntimeContext,
    homeDir?: string,
    private readonly recoveryClaimTtlMs = DEFAULT_RECOVERY_CLAIM_TTL_MS,
    options?: WorkflowRegistryServiceOptions,
  ) {
    this.homeDir = resolve(homeDir ?? resolve(runtime.homeDirectory, DEFAULT_WORKFLOW_HOME));
    this.authorityId = this.homeDir;
    this.allocationAdmission = options?.allocationAdmission;
    this.coordinator = options?.coordinator ?? runtime.registryCoordinator ?? createWorkflowRegistryCoordinator();
  }

  private get store(): WorkflowStorePort {
    const store = this.runtime.workflowStore?.();
    if (!store)
      throw new WorkflowRegistryError({
        code: 'WORKFLOW_STORE_UNAVAILABLE',
        message: 'Workflow run state requires the Po database (po/db), which this host has not bound.',
      });
    return store;
  }

  /**
   * Resolve the effective workspace from CLI/tool input or workflow YAML metadata.
   */
  resolveWorkspace(explicitWorkspace?: string, workflowWorkspace?: string): string {
    return this.slugifySegment(explicitWorkspace || workflowWorkspace || DEFAULT_WORKSPACE, DEFAULT_WORKSPACE);
  }

  /** A retry of the same launcher attempt finds its first request; a changed request is refused. */
  async reserveAdmission(
    intent: WorkflowAdmissionIntent,
  ): Promise<{ intent: WorkflowAdmissionIntent; fresh: boolean }> {
    intent = S.decodeUnknownSync(WorkflowAdmissionIntentSchema)(intent);
    try {
      const reserved = await this.store.reserveAdmission({
        authorityId: this.authorityId,
        launcherSessionId: intent.metadata.launcherSessionId,
        attemptId: intent.metadata.attemptId,
        requestHash: intent.requestHash,
        intent: intent as unknown as WorkflowJsonObject,
      });
      return { intent: S.decodeUnknownSync(WorkflowAdmissionIntentSchema)(reserved.intent), fresh: reserved.fresh };
    } catch (error) {
      if (error instanceof WorkflowStoreError && error.code === 'WORKFLOW_STORE_INVALID_STATE')
        throw new WorkflowRegistryError({
          message: 'Workflow attempt ID was reused with a different request.',
          cause: error,
        });
      throw error;
    }
  }

  async readAdmission(launcher: string, attempt: string): Promise<WorkflowAdmissionIntent | undefined> {
    const admission = await this.store.readAdmission(this.authorityId, launcher, attempt);
    if (!admission) return undefined;
    return S.decodeUnknownSync(WorkflowAdmissionIntentSchema)({
      ...admission.intent,
      ...(admission.rejection ? { rejected: [...admission.rejection] } : {}),
    });
  }

  async rejectAdmission(intent: WorkflowAdmissionIntent, errors: string[]): Promise<void> {
    await this.store.rejectAdmission(
      this.authorityId,
      intent.metadata.launcherSessionId,
      intent.metadata.attemptId,
      errors,
    );
  }

  private recordRef(run: WorkflowRun): PoWorkflowRunRef | undefined {
    const record = this.tryRecord(run);
    return record ? this.runRef(record) : undefined;
  }

  runRef(record: WorkflowRunRecord): PoWorkflowRunRef | undefined {
    const ownerSessionId = record.admission?.ownerSessionId ?? record.env?.PO_SESSION_ID;
    return record.runId && ownerSessionId
      ? { runId: record.runId, runKey: record.runKey, ownerSessionId, registryWorkspace: record.workspace }
      : undefined;
  }

  /**
   * Record what a terminal bound generation owes its coordinator, or that the coordinator acknowledged it.
   * Fenced by run and operation, so a replaced generation is never marked. With `expected`, it writes only
   * while that outcome is still the one owed, so an abandon that lands mid-delivery is never marked delivered.
   */
  async recordSettlement(
    record: WorkflowRunRecord,
    settlement: { outcome: PoWorkflowSettlementOutcome; delivered: boolean },
    expected?: PoWorkflowSettlementOutcome,
  ): Promise<boolean> {
    if (record.stage === RUNNING_STAGE || !record.admission?.binding || !record.runId) return false;
    if (!(await this.ownRun(record.runId))) return false;
    return this.mutate(record.runId, (state) => {
      const current = state.record;
      const admission = current.admission;
      if (
        current.stage === RUNNING_STAGE ||
        admission?.binding?.epoch.operationId !== record.admission?.binding?.epoch.operationId
      )
        return { result: false };
      if (expected !== undefined && owedSettlement(current) !== expected) return { result: false };
      return {
        state: {
          ...state,
          record: {
            ...current,
            admission: { ...admission!, settlement: { ...settlement, at: new Date().toISOString() } },
          },
        },
        result: true,
      };
    });
  }

  /** Exact-ID evidence: every generation stays in the database, including deleted ones. */
  async readRunEvidence(runId: string): Promise<WorkflowRunRecord | undefined> {
    const run = await this.ownRun(runId);
    if (!run) return undefined;
    const state = this.stateOf(run);
    const record = this.validateRunRecord(state.record, this.describe(run));
    return state.archivedProgress ? { ...record, archivedProgress: state.archivedProgress } : record;
  }

  /** Every generation sharing the run's lineage, oldest first. A reused run key shares it, so links must be checked. */
  async readLineageEvidence(runId: string): Promise<WorkflowRunRecord[]> {
    const run = await this.ownRun(runId);
    if (!run) return [];
    const generations = await this.store.listLineage(run.lineageId);
    return generations.flatMap((generation) => {
      const record = generation.authorityId === this.authorityId ? this.tryRecord(generation) : undefined;
      return record ? [record] : [];
    });
  }

  async listRunEvidence(): Promise<WorkflowRunRecord[]> {
    const runs = await this.store.listRuns({ authorityId: this.authorityId, includeTombstoned: true });
    return runs.flatMap((run) => {
      const record = this.tryRecord(run);
      return record ? [record] : [];
    });
  }

  /** Persist the epoch under the authoritative writer, await policy unlocked, then fence and acknowledge atomically. */
  async authorizeExecution(
    handle: WorkflowRunHandle,
    resume = false,
    admitAllocation = this.allocationAdmission,
  ): Promise<WorkflowRunRecord> {
    const prepared = await this.mutate(handle.runId, async (state) => {
      const current = state.record;
      if (current.runId !== handle.runId || current.stage !== RUNNING_STAGE)
        throw new WorkflowRegistryError({ message: 'Workflow generation changed before policy admission.' });
      const request = resume ? this.currentPause(state, handle.runId) : undefined;
      if (
        resume &&
        (request?.action !== 'resume' ||
          (current.executionState !== 'resume_requested' && current.executionState !== 'paused'))
      )
        throw new WorkflowRegistryError({ message: 'Workflow resume request changed.' });
      if (this.currentStop(state, handle.runId))
        throw new WorkflowRegistryError({ message: 'Workflow was stopped before policy admission.' });
      if (admitAllocation) await admitAllocation(structuredClone(current));
      else if (current.allocation || current.admission?.allocation)
        throw new WorkflowRegistryError({
          code: 'WORKFLOW_ALLOCATION_REVALIDATION_UNAVAILABLE',
          message: 'Workflow allocation revalidation is unavailable. Upgrade the execution host.',
        });
      if (!current.admission?.binding) return { result: { record: current, request } };
      const admission = structuredClone(current.admission);
      if (resume) {
        admission.reason = 'resume';
        admission.binding!.epoch.operationId = crypto.randomUUID();
      }
      admission.ready = false;
      const record = { ...current, admission };
      return { state: { ...state, record }, result: { record, request } };
    });
    const admission = prepared.record.admission;
    let environment: Readonly<Record<string, string>> = {};
    if (admission?.binding) {
      const before = this.runtime.beforeWorkflowExecution;
      if (!before)
        throw new WorkflowRegistryError({
          code: 'WORKFLOW_POLICY_COORDINATOR_UNAVAILABLE',
          message: `Workflow policy coordinator is unavailable: ${admission.binding.association.coordinator}`,
        });
      const signal = this.runtime.workflowSignal ?? AbortSignal.any([]);
      signal.throwIfAborted();
      const result = await before({
        binding: structuredClone(admission.binding),
        reason: admission.reason,
        ownerSessionId: admission.ownerSessionId,
        launcherSessionId: admission.launcherSessionId,
        run: this.runRef(prepared.record),
        previousRun: admission.previousRun,
        signal,
      });
      signal.throwIfAborted();
      environment = result?.environment ?? {};
      for (const [key, value] of Object.entries(environment))
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || /^(PO_|WORKFLOW_)/.test(key) || typeof value !== 'string')
          throw new WorkflowConfigurationError({ message: 'Invalid workflow policy environment patch.' });
    } else if (!resume) return prepared.record;
    return this.mutate(handle.runId, (state) => {
      const current = state.record;
      const request = resume ? this.currentPause(state, handle.runId) : undefined;
      if (
        current.runId !== handle.runId ||
        current.stage !== RUNNING_STAGE ||
        current.admission?.binding?.epoch.operationId !== admission?.binding?.epoch.operationId ||
        (resume &&
          (current.executionState !== prepared.record.executionState ||
            request?.action !== 'resume' ||
            request.requestId !== prepared.request?.requestId)) ||
        this.currentStop(state, handle.runId)
      )
        throw new WorkflowRegistryError({ message: 'Workflow policy operation changed or stopped.' });
      const updated: WorkflowRunRecord = { ...current };
      if (admission?.binding) {
        updated.admission = {
          ...current.admission!,
          ready: true,
          environment: { ...current.admission?.environment, ...environment },
        };
        updated.env = { ...current.env, ...environment };
      }
      if (resume) {
        const cursor = current.executionCursor;
        updated.executionState = 'running';
        updated.executionCursor = {
          ...cursor,
          phase: cursor?.phase ?? 'step',
          resumeMode: cursor?.resumeMode ?? 'replay-current',
          executionGeneration: (cursor?.executionGeneration ?? 1) + (cursor?.resumeMode === 'continue-next' ? 0 : 1),
          requestId: request!.requestId,
          revision: (cursor?.revision ?? 0) + 1,
        };
      }
      return { state: { ...state, record: updated }, result: updated };
    });
  }

  /**
   * Admit a new generation of a run key in the `running` stage. A failed run is promoted only with
   * its adopted recovery claim; capacity and the one-running-generation rule are enforced by the store.
   */
  async createRun(input: WorkflowRegistryCreateRunInput): Promise<WorkflowRunHandle> {
    const workspace = this.resolveWorkspace(input.workspace, input.workflowWorkspace);
    const runKey = this.slugifySegment(input.displayName, FALLBACK_RUN_KEY);

    let previous = await this.latest(workspace, runKey);
    if (previous?.lifecycle === 'running') {
      await this.reconcileStaleRunningRecord(workspace, runKey);
      previous = await this.latest(workspace, runKey);
    }
    if (previous?.lifecycle === 'running') throw new WorkflowRunConflictError({ workspace, runKey });

    const previousRecord = previous ? this.tryRecord(previous) : undefined;
    const previousStage = previousRecord?.stage;
    if (input.recoveryPreviousRunId !== undefined && input.recoveryPreviousRunId !== previous?.runId)
      throw new WorkflowRecoveryError({ message: 'Workflow recovery generation changed.' });
    let claim: WorkflowClaim | undefined;
    if (previousStage === ERROR_STAGE) {
      claim = await this.assertRecoveryPromotion(workspace, runKey, input.recoveryClaimId);
      if (claim.runId !== previous?.runId)
        throw new WorkflowRecoveryError({ message: 'Workflow recovery generation changed.' });
    } else if (input.recoveryClaimId) {
      throw new WorkflowRecoveryError({
        message: previous
          ? `Workflow recovery claim does not target a failed run: ${workspace}/${runKey}`
          : `Workflow recovery claim target no longer exists: ${workspace}/${runKey}`,
      });
    }

    const runDir = await this.getRunDirectory(workspace, runKey);
    getOrThrow(await this.runtime.fs.createDir(runDir, { recursive: true }, this.runtime.ioContext));
    if (previous) {
      // The legacy decision gate still writes these into the content root; a new generation starts without them.
      await this.removeFileIfExists(resolve(runDir, FIX_FILENAME));
      await this.removeFileIfExists(resolve(runDir, PROCEED_FILENAME));
    }

    const runId = crypto.randomUUID();
    const recoveredFrom = claim && previous ? this.recordRef(previous) : undefined;
    // A recovery never gives back recoveries its run already spent, whatever the caller passes.
    const recoveries = Math.max(input.recoveries ?? 0, claim ? (previousRecord?.recoveries ?? 0) : 0);
    const runRecord: WorkflowRunRecord = {
      ...(recoveredFrom ? { recoveredFrom } : {}),
      activeRepairId: input.activeRepairId,
      admission: input.admission,
      configuration: input.configuration,
      continueOnError: input.continueOnError,
      displayName: input.displayName,
      dryRun: input.dryRun,
      env: input.env,
      ...(input.environmentBinding === undefined ? {} : { environmentBinding: input.environmentBinding }),
      inputs: input.inputs,
      job: input.job,
      launcher: input.launcher,
      runKey,
      prompt: input.prompt,
      runner: input.runner,
      ...(input.command === undefined ? {} : { command: input.command }),
      ...(input.selectionWarnings?.length ? { selectionWarnings: input.selectionWarnings } : {}),
      ...(input.choice === undefined ? {} : { choice: input.choice }),
      ...(input.profile === undefined ? {} : { profile: input.profile }),
      ...(input.allocation === undefined ? {} : { allocation: input.allocation }),
      ...(input.team === undefined ? {} : { team: input.team }),
      ...(input.identities === undefined ? {} : { identities: input.identities }),
      ...(recoveries > 0 ? { recoveries } : {}),
      runDirectory: input.runDirectory,
      runId,
      secretFile: input.secretFile,
      executionState: 'running',
      executionCursor: {
        executionGeneration: 1,
        phase: 'starting',
        resumeMode: 'continue-next',
        revision: 0,
      },
      stage: RUNNING_STAGE,
      startedAt: new Date().toISOString(),
      ...(this.runtime.workflowHost.durable
        ? { hostOwner: this.runtime.workflowHost.durable.owner }
        : { pid: input.pid ?? this.runtime.workflowHost.processId }),
      workflowPath: input.workflowPath,
      workflowId: input.workflowId,
      workflowName: input.workflowName,
      ...(input.workflowDescription === undefined ? {} : { workflowDescription: input.workflowDescription }),
      workspace,
    };
    const record = this.validateRunRecord(runRecord, `${workspace}/${runKey}`);

    const durable = this.runtime.workflowHost.durable;
    durable?.assertOwnership();
    const recovery = claim &&
      previous && {
        resourceKey: claim.resourceKey,
        claimId: claim.acquisitionId,
        previousRunId: previous.runId,
        fence: await this.fence(),
      };
    await durable?.setRunActive?.(runId, true);
    const admitted = await this.store.admitRun({
      authorityId: this.authorityId,
      workspaceId: workspace,
      runKey,
      runId,
      launcherSessionId: REGISTRY_LAUNCHER,
      attemptId: runId,
      requestHash: runId,
      ownerSessionId: workflowRunOwner(record) ?? '',
      runLauncherSessionId: workflowRunLauncher(record),
      configuration: (input.configuration ?? {}) as WorkflowJsonObject,
      context: input.prompt === undefined ? {} : { prompt: input.prompt },
      state: { record } as unknown as WorkflowJsonObject,
      ...(input.maxActive === undefined ? {} : { maxActive: input.maxActive }),
      ...(recovery ? { recovery } : {}),
    });
    if (admitted.status !== 'admitted') {
      await durable?.setRunActive?.(runId, false);
      if (admitted.status === 'rejected' && admitted.reason === 'recovery-changed')
        throw new WorkflowRecoveryError({ message: 'Workflow recovery generation or claim changed before admission.' });
      if (admitted.status === 'rejected' && admitted.reason === 'capacity')
        throw new WorkflowRegistryError({
          message: `Workspace "${workspace}" already has ${input.maxActive} running workflow(s); wait for one to finish.`,
        });
      throw new WorkflowRunConflictError({ workspace, runKey });
    }
    if (claim) await this.store.releaseClaim(claim);
    this.notify(runId);

    return this.handleFor(record);
  }

  /**
   * Finalize a workflow run by recording its terminal stage and outcome.
   */
  async finalizeRun(handle: WorkflowRunHandle, input: WorkflowRegistryFinalizeRunInput): Promise<WorkflowRunHandle> {
    await this.mutate(handle.runId, (state) => {
      const currentRecord = state.record;
      if (currentRecord.runId !== handle.runId || currentRecord.stage !== RUNNING_STAGE)
        throw new WorkflowRegistryError({ message: 'Workflow generation changed before finalization.' });
      const stoppedByUser = this.currentStop(state, handle.runId);
      const finalRecord: WorkflowRunRecord = {
        ...currentRecord,
        errorMessage: input.errorMessage,
        executionCursor: undefined,
        executionState: undefined,
        exitCode: input.exitCode,
        failedJob:
          input.outcome === 'interrupted' ? (currentRecord.executionCursor?.job ?? input.failedJob) : input.failedJob,
        failureReason: input.failureReason,
        finishedAt: new Date().toISOString(),
        fixLoopCycle: input.fixLoopCycle,
        outcome: input.outcome,
        pid: currentRecord.pid,
        stage: input.stage,
        ...(stoppedByUser ? { stoppedByUser: true } : {}),
        wait: input.wait,
      };
      const { pause: _pause, finalizing: _finalizing, ...rest } = state;
      return {
        state: { ...rest, record: finalRecord },
        event: { kind: 'finalized', payload: { stage: input.stage, outcome: input.outcome ?? null } },
        result: undefined,
      };
    });
    // A completed run keeps its heads and every version a verdict, acceptance or assignment
    // references; the bytes of the rest are swept. The sweep is idempotent, so a failed one only
    // leaves bytes for a later sweep and never fails the run that already completed.
    if (input.stage === 'completed') {
      await new WorkflowContentService(this.runtime)
        .sweep({ runId: handle.runId, runDir: handle.runDir })
        .catch((error: unknown) => {
          const message = error instanceof Error ? error.message : String(error);
          this.runtime.workflowHost.writeStderr(`Workflow content sweep failed for ${handle.runId}: ${message}\n`);
        });
    }
    return { ...handle };
  }

  /**
   * Request graceful interruption for a running workflow.
   */
  async requestStop(
    workspace: string | undefined,
    runKey: string,
    reason: string | undefined,
    expectedRunId: string,
  ): Promise<WorkflowStopRequest> {
    const run = await this.requireLiveRunning(workspace, runKey, expectedRunId);
    const request: WorkflowStopRequest = {
      reason: reason?.trim() ? reason.trim() : undefined,
      requestedAt: new Date().toISOString(),
      runId: run.runId,
      schemaVersion: 1,
    };
    return this.mutate(run.runId, (state) => {
      this.assertControllable(state, run.runId, run);
      return {
        state: { ...state, stop: request },
        event: { kind: 'control', payload: { action: 'stop', reason: request.reason ?? null } },
        result: request,
      };
    });
  }

  async requestPause(
    workspace: string | undefined,
    runKey: string,
    reason: string | undefined,
    expectedRunId: string,
  ): Promise<WorkflowPauseRequest> {
    const run = await this.requireLiveRunning(workspace, runKey, expectedRunId);
    const outcome = await this.mutate(run.runId, (state) => {
      this.assertControllable(state, run.runId, run);
      if (state.finalizing)
        throw new WorkflowRegistryError({ message: `Workflow is finalizing: ${run.workspaceId}/${run.runKey}` });
      const record = state.record;
      const executionState = record.executionState ?? 'running';
      const existing = this.currentPause(state, run.runId);
      if (existing?.action === 'pause' && (executionState === 'pause_requested' || executionState === 'paused'))
        return { result: { request: existing, record, fresh: false } };
      if (executionState === 'resume_requested') {
        throw new WorkflowRegistryError({ message: `Workflow is resuming: ${run.workspaceId}/${run.runKey}` });
      }
      if (executionState !== 'running') {
        throw new WorkflowRegistryError({
          message: `Workflow cannot be paused from execution state ${executionState}: ${run.workspaceId}/${run.runKey}`,
        });
      }
      const revision = record.executionCursor?.revision ?? 0;
      const request: WorkflowPauseRequest = {
        action: 'pause',
        schemaVersion: 1,
        reason: reason?.trim() ? reason.trim() : undefined,
        requestId: crypto.randomUUID(),
        requestedAt: new Date().toISOString(),
        revision,
        runId: run.runId,
      };
      const updated: WorkflowRunRecord = {
        ...record,
        executionState: 'pause_requested',
        executionCursor: {
          ...(record.executionCursor ?? {
            executionGeneration: 1,
            phase: 'unknown',
            resumeMode: 'replay-current',
          }),
          requestId: request.requestId,
          resumeMode: 'replay-current',
          revision: revision + 1,
        },
      };
      return {
        state: { ...state, record: updated, pause: request },
        event: { kind: 'control', payload: { action: 'pause', requestId: request.requestId } },
        result: { request, record, fresh: true },
      };
    });
    if (!outcome.fresh) return outcome.request as WorkflowPauseRequest;
    const { record, request } = outcome;
    const progress = this.progressFor(run.runId);
    const progressJob = record.executionCursor?.job ?? record.job ?? record.executionCursor?.phase ?? 'workflow';
    if (record.executionCursor?.stepName) {
      await progress.stepFinished(
        progressJob,
        record.executionCursor.stepName,
        'pause_requested',
        (request as WorkflowPauseRequest).reason,
      );
    } else {
      await progress.jobFinished(progressJob, 'pause_requested', (request as WorkflowPauseRequest).reason);
    }
    return request as WorkflowPauseRequest;
  }

  async requestResume(
    workspace: string | undefined,
    runKey: string,
    expectedRunId: string,
  ): Promise<WorkflowResumeRequest> {
    const run = await this.requireLiveRunning(workspace, runKey, expectedRunId);
    return this.mutate(run.runId, (state) => {
      this.assertControllable(state, run.runId, run);
      if (state.finalizing)
        throw new WorkflowRegistryError({ message: `Workflow is finalizing: ${run.workspaceId}/${run.runKey}` });
      const record = state.record;
      const executionState = record.executionState ?? 'running';
      const existing = this.currentPause(state, run.runId);
      if (existing?.action === 'resume' && (executionState === 'resume_requested' || executionState === 'running'))
        return { result: existing };
      if (executionState !== 'paused' || existing?.action !== 'pause') {
        throw new WorkflowRegistryError({ message: `Workflow is not paused: ${run.workspaceId}/${run.runKey}` });
      }
      const revision = record.executionCursor?.revision ?? existing.revision;
      const request: WorkflowResumeRequest = {
        action: 'resume',
        schemaVersion: 1,
        requestId: crypto.randomUUID(),
        requestedAt: new Date().toISOString(),
        revision,
        runId: run.runId,
      };
      const updated: WorkflowRunRecord = {
        ...record,
        executionState: 'resume_requested',
        executionCursor: {
          ...(record.executionCursor ?? {
            executionGeneration: 1,
            phase: 'unknown',
            resumeMode: 'replay-current',
          }),
          requestId: request.requestId,
          resumeMode: record.executionCursor?.resumeMode ?? 'replay-current',
          revision: revision + 1,
        },
      };
      return {
        state: { ...state, record: updated, pause: request },
        event: { kind: 'control', payload: { action: 'resume', requestId: request.requestId } },
        result: request,
      };
    });
  }

  async readPauseRequest(
    handle: Pick<WorkflowRunHandle, 'runId'>,
  ): Promise<WorkflowPauseRequest | WorkflowResumeRequest | null> {
    const run = await this.ownRun(handle.runId);
    return run ? (this.currentPause(this.stateOf(run), handle.runId) ?? null) : null;
  }

  async updateExecutionState(
    handle: Pick<WorkflowRunHandle, 'runId' | 'workspace' | 'runKey'>,
    executionState: WorkflowExecutionState,
    executionCursor?: WorkflowExecutionCursor,
    expectedRevision?: number,
  ): Promise<WorkflowRunRecord> {
    return this.mutate(handle.runId, (state) => {
      const current = state.record;
      if (current.stage !== RUNNING_STAGE || (current.runId && current.runId !== handle.runId)) {
        throw new WorkflowRegistryError({
          message: `Workflow run is no longer controllable: ${handle.workspace}/${handle.runKey}`,
        });
      }
      const currentRevision = current.executionCursor?.revision ?? 0;
      if (expectedRevision !== undefined && currentRevision !== expectedRevision) {
        throw new WorkflowRegistryError({
          message: `Workflow control revision changed for ${handle.workspace}/${handle.runKey}`,
        });
      }
      const updated: WorkflowRunRecord = {
        ...current,
        executionCursor: executionCursor ?? current.executionCursor,
        executionState,
      };
      return { state: { ...state, record: updated }, result: updated };
    });
  }

  async updateExecutionCursor(
    handle: Pick<WorkflowRunHandle, 'runId' | 'workspace' | 'runKey'>,
    patch: Partial<WorkflowExecutionCursor>,
  ): Promise<WorkflowRunRecord> {
    return this.mutate(handle.runId, (state) => {
      const current = state.record;
      if (current.stage !== RUNNING_STAGE || (current.runId && current.runId !== handle.runId)) {
        throw new WorkflowRegistryError({
          message: `Workflow run is no longer controllable: ${handle.workspace}/${handle.runKey}`,
        });
      }
      const currentCursor =
        current.executionCursor ??
        ({
          executionGeneration: 1,
          phase: 'unknown',
          resumeMode: 'continue-next',
          revision: 0,
        } satisfies WorkflowExecutionCursor);
      const updated: WorkflowRunRecord = {
        ...current,
        executionCursor: {
          ...currentCursor,
          ...patch,
          revision: currentCursor.revision ?? 0,
        },
      };
      return { state: { ...state, record: updated }, result: updated };
    });
  }

  /** Preserve this generation before the host interrupts its in-process runner. */
  async markResumable(
    run: { workspace: string; runKey: string; runId: string },
    reason: 'released' | 'host_shutdown',
  ): Promise<void> {
    await this.mutate(run.runId, (state) => {
      const current = state.record;
      if (current.stage !== RUNNING_STAGE || current.runId !== run.runId) {
        throw new WorkflowRegistryError({
          message: `Workflow run is no longer controllable: ${run.workspace}/${run.runKey}`,
        });
      }
      const resume =
        current.executionState === 'paused' || this.currentStop(state, run.runId)
          ? undefined
          : { reason, at: new Date().toISOString() };
      return { state: { ...state, record: { ...current, resume } }, result: undefined };
    });
  }

  /**
   * A stopped or abandoned parked run waits for nothing; only the generation that parked changes. It holds the
   * recovery claim meanwhile, so a resume that already claimed the run refuses this and one that comes after
   * sees no wait.
   */
  async clearWait(
    run: { workspace: string; runKey: string; runId: string },
    reason?: string,
    options?: { stoppedByUser?: boolean },
  ): Promise<void> {
    const claim = await this.claimRunRecovery(run.workspace, run.runKey);
    try {
      await this.mutate(run.runId, (state) => {
        const current = state.record;
        if (current.runId !== run.runId)
          throw new WorkflowRegistryError({ message: `Workflow generation changed: ${run.workspace}/${run.runKey}` });
        if (current.wait === undefined) return { result: undefined };
        return {
          state: {
            ...state,
            record: {
              ...current,
              wait: undefined,
              ...(reason === undefined ? {} : { errorMessage: reason }),
              ...(options?.stoppedByUser ? { stoppedByUser: true } : {}),
            },
          },
          result: undefined,
        };
      });
    } finally {
      await this.releaseRunRecoveryClaim(run.workspace, run.runKey, claim.claimId);
    }
  }

  /** A parked run its owner could not resume keeps why, so it waits for the person instead of being retried. */
  async blockWait(run: { workspace: string; runKey: string; runId?: string }, reason: string): Promise<void> {
    if (!run.runId || !(await this.ownRun(run.runId))) return;
    await this.mutate(run.runId, (state) => {
      const current = state.record;
      if (current.runId !== run.runId || current.wait === undefined) return { result: undefined };
      return {
        state: { ...state, record: { ...current, wait: { ...current.wait, blocked: reason } } },
        result: undefined,
      };
    });
  }

  /** A run the restart sweep could not revive no longer waits to resume on its own. */
  async clearResume(
    run: Pick<WorkflowRunRecord, 'runId' | 'runKey' | 'workspace'>,
    ownerSessionId: string,
  ): Promise<void> {
    if (!run.runId || !(await this.ownRun(run.runId))) return;
    await this.mutate(run.runId, (state) => {
      const current = state.record;
      if (workflowRunOwner(current) !== ownerSessionId || current.stage !== ERROR_STAGE || !current.resume)
        return { result: undefined };
      return { state: { ...state, record: { ...current, resume: undefined } }, result: undefined };
    });
  }

  async updateConfiguration(
    handle: WorkflowRunHandle,
    configuration: NonNullable<WorkflowRunRecord['configuration']>,
  ): Promise<void> {
    await this.mutate(handle.runId, (state) => {
      const record = state.record;
      if (record.runId !== handle.runId || record.stage !== RUNNING_STAGE)
        throw new WorkflowRegistryError({ message: 'Workflow configuration generation changed.' });
      return { state: { ...state, record: { ...record, configuration } }, result: undefined };
    });
  }

  async clearPauseRequest(handle: Pick<WorkflowRunHandle, 'runId'>): Promise<void> {
    await this.mutate(handle.runId, (state) => {
      if (!state.pause) return { result: undefined };
      const { pause: _pause, ...rest } = state;
      return { state: rest, result: undefined };
    });
  }

  async markFinalizing(handle: WorkflowRunHandle): Promise<void> {
    await this.mutate(handle.runId, (state) => {
      const current = state.record;
      if (current.stage !== RUNNING_STAGE || (current.runId && current.runId !== handle.runId)) {
        throw new WorkflowRegistryError({
          message: `Workflow run is no longer finalizable: ${handle.workspace}/${handle.runKey}`,
        });
      }
      return {
        state: { ...state, finalizing: { at: new Date().toISOString(), runId: handle.runId } },
        result: undefined,
      };
    });
  }

  /**
   * Check whether a workflow run has been asked to stop.
   */
  async hasStopRequest(handle: Pick<WorkflowRunHandle, 'runId'>): Promise<boolean> {
    const run = await this.ownRun(handle.runId);
    return run ? this.currentStop(this.stateOf(run), handle.runId) : false;
  }

  async stoppedRunIds(ids: readonly string[]): Promise<Set<string>> {
    const runs = await this.store.readRunsById(this.authorityId, ids);
    return new Set(runs.filter((run) => this.currentStop(this.stateOf(run), run.runId)).map((run) => run.runId));
  }

  /**
   * Call `listener` whenever this run's state changes. Writes in this process wake it at once;
   * writes by another process are seen by polling the run's revision.
   */
  watchRun(runId: string, listener: () => void): () => void {
    return this.subscribe(runId, listener);
  }

  /** Observe local writes only. Other processes are covered by the observer's reconciliation sweep. */
  watchRuns(listener: () => void): () => void {
    return this.subscribe(ANY_RUN, listener);
  }

  private subscribe(runId: string, listener: () => void): () => void {
    const store = this.store;
    return this.coordinator.subscribe(store, runId, listener, this, (watch, byRun) =>
      this.startPoll(store, runId, watch, byRun),
    );
  }

  private startPoll(
    store: WorkflowStorePort,
    runId: string,
    watch: WorkflowControlWatch,
    byRun: Map<string, WorkflowControlWatch>,
  ): { readonly stop: () => void } {
    const scoped = readScopedCoordinator(this.coordinator);
    if (scoped?.isClosed()) {
      watch.listeners.clear();
      byRun.delete(runId);
      return { stop: () => {} };
    }
    let active = true;
    const stopDeferred = Deferred.makeUnsafe<void>();
    const handle = {
      stop: () => {
        if (!active) return;
        active = false;
        Deferred.doneUnsafe(stopDeferred, Exit.void);
      },
    };
    watch.poll = handle;
    const retire = () => {
      if (byRun.get(runId) !== watch || watch.poll !== handle) return;
      active = false;
      if (scoped?.isClosed()) {
        watch.listeners.clear();
        byRun.delete(runId);
        scoped.deleteRevisionSync(store, runId);
        return;
      }
      // A replacement can subscribe before its predecessor retires. Transfer the last
      // revision, not the old invocation, so a write during reload is still observed.
      for (const [wake, owner] of watch.listeners) {
        if (owner.runtime.invocation === this.runtime.invocation) watch.listeners.delete(wake);
      }
      const next = watch.listeners.values().next().value;
      if (next) next.startPoll(store, runId, watch, byRun);
      else {
        byRun.delete(runId);
        scoped?.deleteRevisionSync(store, runId);
      }
    };
    const poll = scoped
      ? Effect.gen({ self: this }, function* () {
          const fiber = yield* scoped.startScopedPoll(store, runId, (revisionRef) =>
            Effect.scoped(
              Effect.gen({ self: this }, function* () {
                yield* Effect.addFinalizer(() => Effect.sync(retire));
                yield* Effect.raceFirst(
                  this.#pollRevision(store, runId, watch, revisionRef),
                  Deferred.await(stopDeferred),
                );
              }),
            ),
          );
          yield* Fiber.await(fiber).pipe(
            Effect.onInterrupt(() =>
              Effect.sync(() => {
                handle.stop();
                retire();
              }),
            ),
          );
        })
      : Effect.scoped(
          Effect.gen({ self: this }, function* () {
            yield* Effect.addFinalizer(() => Effect.sync(retire));
            yield* Effect.raceFirst(this.#pollRevision(store, runId, watch), Deferred.await(stopDeferred));
          }),
        );
    const invocation = this.runtime.invocation ?? createUnmountedWorkflowInvocation();
    void runWorkflowBoundary(invocation, 'registry.poll_control', poll).catch(() => {
      // A generation that has already retired refuses entry before finalizer registration.
      handle.stop();
      retire();
    });
    return handle;
  }

  #pollRevision(
    store: WorkflowStorePort,
    runId: string,
    watch: WorkflowControlWatch,
    revisionRef?: WorkflowRegistryRevisionRef,
  ) {
    let lastFailure: string | undefined;
    // Establish the baseline immediately, before a remote write can race the first interval.
    return workflowPromise(() => store.readRunRevision(runId)).pipe(
      Effect.tap((current) =>
        Effect.gen({ self: this }, function* () {
          lastFailure = undefined;
          const previous = revisionRef ? yield* revisionRef.get : watch.revision;
          if (current !== undefined && previous !== undefined && current !== previous)
            this.deliver(runId, [...watch.listeners.keys()]);
          watch.revision = current;
          if (revisionRef) yield* revisionRef.set(current);
        }),
      ),
      Effect.catch((error) =>
        Effect.sync(() => {
          const cause = workflowBoundaryCause(error);
          const message = cause instanceof Error ? cause.message : String(cause);
          if (message !== lastFailure)
            this.runtime.workflowHost.writeStderr(`Workflow run ${runId} poll failed: ${message}\n`);
          lastFailure = message;
        }),
      ),
      Effect.repeat(Schedule.spaced(CONTROL_POLL_MS)),
    );
  }

  /** The current record of one generation. */
  async readRunRecordById(runId: string): Promise<WorkflowRunRecord> {
    const run = await this.ownRun(runId);
    if (!run) throw new WorkflowReferenceError({ message: `Workflow run not found: ${runId}` });
    return this.validateRunRecord(this.stateOf(run).record, this.describe(run));
  }

  /**
   * Claim one terminal failed run for recovery. The claim row is the cross-process
   * compare-and-set: exactly one process may advance from inspection to replay.
   */
  async claimRunRecovery(
    workspace: string | undefined,
    runKey: string,
    ownerSessionId?: string,
  ): Promise<WorkflowRecoveryClaim> {
    const resolvedWorkspace = this.resolveWorkspace(workspace);
    const resolvedRunKey = this.slugifySegment(runKey, FALLBACK_RUN_KEY);
    const run = await this.latest(resolvedWorkspace, resolvedRunKey);
    if (!run || this.tryRecord(run)?.stage !== ERROR_STAGE) {
      throw new WorkflowReferenceError({
        message: `Workflow run not found: ${resolvedWorkspace}/${ERROR_STAGE}/${runKey}`,
      });
    }
    const claimedAt = new Date().toISOString();
    const detail = { claimedAt, ...(ownerSessionId?.trim() ? { ownerSessionId: ownerSessionId.trim() } : {}) };
    const acquire = async () =>
      this.store.acquireClaim({
        resourceKey: this.recoveryKey(resolvedWorkspace, resolvedRunKey),
        purpose: RECOVERY_PURPOSE,
        fence: await this.fence(),
        ttlMs: this.recoveryClaimTtlMs,
        runId: run.runId,
        detail,
      });
    const claim =
      (await acquire()) ??
      ((await this.reclaimAbandonedRecoveryClaim(resolvedWorkspace, resolvedRunKey)) ? await acquire() : undefined);
    if (!claim)
      throw new WorkflowRecoveryError({
        message: `Workflow recovery is already claimed: ${resolvedWorkspace}/${runKey}`,
      });
    return this.recoveryClaimFrom(claim);
  }

  /**
   * Consume a claim handed from an embedding process to one recovery process. The claim ID is the
   * capability; adoption moves the claim to this activation, exactly once.
   */
  async adoptRunRecoveryClaim(
    workspace: string | undefined,
    runKey: string,
    claimId: string,
  ): Promise<WorkflowRecoveryClaim> {
    const resolvedWorkspace = this.resolveWorkspace(workspace);
    const resolvedRunKey = this.slugifySegment(runKey, FALLBACK_RUN_KEY);
    const resourceKey = this.recoveryKey(resolvedWorkspace, resolvedRunKey);
    try {
      const adopted = await this.store.adoptClaim(
        { authorityId: this.authorityId, resourceKey, acquisitionId: claimId },
        await this.fence(),
      );
      return this.recoveryClaimFrom(adopted);
    } catch (error) {
      if (!(error instanceof WorkflowStoreError) || error.code !== 'WORKFLOW_STORE_CLAIM_LOST') throw error;
      const current = await this.store.readClaim(this.authorityId, resourceKey);
      if (current?.acquisitionId === claimId && current.state === 'adopted')
        throw new WorkflowRecoveryError({
          message: `Workflow recovery claim is already adopted: ${resolvedWorkspace}/${runKey}`,
          cause: error,
        });
      throw new WorkflowRecoveryError({
        message: `Workflow recovery claim was not authorized: ${resolvedWorkspace}/${runKey}`,
        cause: error,
      });
    }
  }

  /** Release a claim when recovery validation fails before replay starts. */
  async releaseRunRecoveryClaim(workspace: string | undefined, runKey: string, claimId: string): Promise<void> {
    await this.store.releaseClaim({
      authorityId: this.authorityId,
      resourceKey: this.recoveryKey(this.resolveWorkspace(workspace), this.slugifySegment(runKey, FALLBACK_RUN_KEY)),
      acquisitionId: claimId,
    });
  }

  /** Verify the exact adopted capability before admitting a recovered generation. */
  private async assertRecoveryPromotion(
    workspace: string,
    runKey: string,
    recoveryClaimId?: string,
  ): Promise<WorkflowClaim> {
    if (!recoveryClaimId) {
      throw new WorkflowRecoveryError({ message: `Workflow recovery claim is required: ${workspace}/${runKey}` });
    }
    const claim = await this.store.readClaim(this.authorityId, this.recoveryKey(workspace, runKey));
    if (claim?.acquisitionId !== recoveryClaimId) {
      throw new WorkflowRecoveryError({
        message: `Workflow recovery claim was not authorized: ${workspace}/${runKey}`,
      });
    }
    if (claim.state !== 'adopted') {
      throw new WorkflowRecoveryError({ message: `Workflow recovery claim was not adopted: ${workspace}/${runKey}` });
    }
    return claim;
  }

  /**
   * Reclaim a claim whose claimant or adopter is gone. An unexpired claim of a live process,
   * and an adopted claim of a live adopter, stay held.
   */
  private async reclaimAbandonedRecoveryClaim(workspace: string, runKey: string): Promise<boolean> {
    const claim = await this.store.readClaim(this.authorityId, this.recoveryKey(workspace, runKey));
    if (!claim) return true;
    const owner = this.claimOwner(claim);
    const alive = owner !== undefined && this.isOwnerAlive(owner);
    if (claim.state === 'adopted' ? alive : alive && claim.expiresAt > Date.now()) return false;
    await this.store.releaseClaim(claim);
    return true;
  }

  private recoveryKey(workspace: string, runKey: string): string {
    return `${RECOVERY_PURPOSE}:${workspace}/${runKey}`;
  }

  private recoveryClaimFrom(claim: WorkflowClaim): WorkflowRecoveryClaim {
    const detail = claim.detail ?? {};
    const owner = this.claimOwner(claim);
    return {
      claimId: claim.acquisitionId,
      claimedAt: typeof detail.claimedAt === 'string' ? detail.claimedAt : new Date().toISOString(),
      ...(claim.runId === undefined ? {} : { runId: claim.runId }),
      ...(typeof detail.ownerSessionId === 'string' ? { ownerSessionId: detail.ownerSessionId } : {}),
      ...owner,
    };
  }

  /** Activation owners name the process or durable host that holds them. */
  private ownerName(): string {
    const durable = this.runtime.workflowHost.durable;
    return durable
      ? `durable:${durable.owner.generation}:${durable.owner.token}`
      : `pid:${this.runtime.workflowHost.processId}`;
  }

  private claimOwner(claim: WorkflowClaim): { pid?: number; hostOwner?: WorkflowHostOwner } | undefined {
    const pid = /^pid:(\d+)$/.exec(claim.owner);
    if (pid) return { pid: Number(pid[1]) };
    const durable = /^durable:(\d+):(.+)$/.exec(claim.owner);
    if (durable) return { hostOwner: { generation: Number(durable[1]), token: durable[2]! } };
    return undefined;
  }

  private fence(): Promise<WorkflowFence> {
    return this.store.currentActivation(this.authorityId, this.ownerName());
  }

  /** Admits one execution of a step slot under this activation's fence. */
  async admitStepAttempt(input: Omit<AdmitAttemptInput, 'fence'>): Promise<AdmitAttemptResult> {
    return this.store.admitAttempt({ ...input, fence: await this.fence() });
  }

  /** The one session that may record this attempt's outcome. */
  async bindStepSession(attemptId: string, sessionId: string): Promise<WorkflowAttempt> {
    return this.store.bindAttemptSession(attemptId, sessionId, await this.fence());
  }

  readStepAttempt(attemptId: string): Promise<WorkflowAttempt | undefined> {
    return this.store.readAttempt(attemptId);
  }

  /** The run a step belongs to, with its effective context; undefined for another authority's run. */
  async readStepRun(
    runId: string,
  ): Promise<{ runId: string; runKey: string; workspace: string; context: WorkflowJsonObject } | undefined> {
    const run = await this.ownRun(runId);
    return run && { runId: run.runId, runKey: run.runKey, workspace: run.workspaceId, context: run.context };
  }

  recordStepOutcome(attemptId: string, outcome: WorkflowStepOutcome, sessionId: string): Promise<RecordOutcomeResult> {
    return this.store.recordOutcome(attemptId, outcome, sessionId);
  }

  nudgeStepAttempt(attemptId: string, cap: number): Promise<boolean> {
    return this.store.recordNudge(attemptId, cap);
  }

  async parkStepAttempt(attemptId: string, wait: WorkflowJsonObject): Promise<WorkflowAttempt> {
    return this.store.parkAttempt(attemptId, wait, await this.fence());
  }

  /** Claims the parked attempt's resume once; a duplicate or late wake gets undefined. */
  async resumeStepAttempt(attemptId: string, epoch: number): Promise<WorkflowAttempt | undefined> {
    return this.store.admitResume(attemptId, epoch, await this.fence());
  }

  async settleStepAttempt(attemptId: string, result: WorkflowJsonObject): Promise<WorkflowAttempt> {
    return this.store.settleAttempt(attemptId, result, await this.fence());
  }

  /**
   * Read a workflow run by workspace, stage, and run key.
   */
  async readRunByKey(workspace: string | undefined, stage: WorkflowStage, runKey: string): Promise<WorkflowRunRecord> {
    const resolvedWorkspace = this.resolveWorkspace(workspace);
    const resolvedRunKey = this.slugifySegment(runKey, FALLBACK_RUN_KEY);
    const run = await this.latest(resolvedWorkspace, resolvedRunKey);
    const record = run ? this.validateRunRecord(this.stateOf(run).record, this.describe(run)) : undefined;
    if (!record || record.stage !== stage) {
      throw new WorkflowReferenceError({ message: `Workflow run not found: ${resolvedWorkspace}/${stage}/${runKey}` });
    }
    return record;
  }

  /**
   * Read a terminal fix.md artifact from a staged run without mutating it.
   */
  async readRunFixContent(workspace: string | undefined, stage: WorkflowStage, runKey: string): Promise<string | null> {
    const resolvedWorkspace = this.resolveWorkspace(workspace);
    const resolvedRunKey = this.slugifySegment(runKey, FALLBACK_RUN_KEY);
    const run = await this.latest(resolvedWorkspace, resolvedRunKey);
    if (!run || this.tryRecord(run)?.stage !== stage) return null;
    return this.readContentFile(resolve(await this.getRunDirectory(resolvedWorkspace, resolvedRunKey), FIX_FILENAME));
  }

  /**
   * Read one durable repair record from a staged workflow run.
   */
  async readRunRepair(
    workspace: string | undefined,
    stage: WorkflowStage,
    runKey: string,
    repairId: string,
  ): Promise<WorkflowRepairRecord> {
    if (!/^\d+$/.test(repairId)) {
      throw new WorkflowConfigurationError({ message: `Invalid workflow repair ID: ${repairId}` });
    }

    const resolvedWorkspace = this.resolveWorkspace(workspace);
    const resolvedRunKey = this.slugifySegment(runKey, FALLBACK_RUN_KEY);
    const run = await this.latest(resolvedWorkspace, resolvedRunKey);
    if (!run || this.tryRecord(run)?.stage !== stage)
      throw new WorkflowReferenceError({ message: `Workflow run not found: ${resolvedWorkspace}/${stage}/${runKey}` });
    const repairPath = resolve(
      await this.getRunDirectory(resolvedWorkspace, resolvedRunKey),
      ISSUES_DIRNAME,
      repairId,
      REPAIR_FILENAME,
    );
    const content = getOrThrow(await this.runtime.fs.readTextFile(repairPath, this.runtime.ioContext));
    return S.decodeUnknownSync(WorkflowRepairRecordSchema)(JSON.parse(content));
  }

  /**
   * Persist the active repair pointer and fix-cycle progress on a running record.
   */
  async updateRepairState(
    handle: Pick<WorkflowRunHandle, 'runId'>,
    input: WorkflowRegistryRepairStateInput,
  ): Promise<WorkflowRunRecord> {
    return this.mutate(handle.runId, (state) => {
      const current = state.record;
      const updated: WorkflowRunRecord = {
        ...current,
        activeRepairId: input.activeRepairId === null ? undefined : (input.activeRepairId ?? current.activeRepairId),
        fixLoopCycle: input.fixLoopCycle ?? current.fixLoopCycle,
      };
      return { state: { ...state, record: updated }, result: updated };
    });
  }

  /** Keep the prompt the trigger resolved: the record, not a context file, is its authority. */
  async recordPrompt(handle: Pick<WorkflowRunHandle, 'runId'>, prompt: string): Promise<WorkflowRunRecord> {
    return this.mutate(handle.runId, (state) => {
      const updated: WorkflowRunRecord = { ...state.record, prompt };
      return { state: { ...state, record: updated }, result: updated };
    });
  }

  /** Append a forward jump a repair took, in the order the run took it. */
  async recordProceed(
    handle: Pick<WorkflowRunHandle, 'runId'>,
    proceed: NonNullable<WorkflowRunRecord['proceeds']>[number],
  ): Promise<WorkflowRunRecord> {
    return this.mutate(handle.runId, (state) => {
      const updated: WorkflowRunRecord = { ...state.record, proceeds: [...(state.record.proceeds ?? []), proceed] };
      return { state: { ...state, record: updated }, result: updated };
    });
  }
  /**
   * Keep the member a role-bound job execution was admitted as, before any of
   * its steps runs. Fenced to this generation, so a stale process cannot write.
   */
  async recordIdentity(
    handle: Pick<WorkflowRunHandle, 'runId' | 'workspace' | 'runKey'>,
    key: string,
    binding: NonNullable<WorkflowRunRecord['identities']>[string],
  ): Promise<void> {
    await this.mutate(handle.runId, (state) => {
      const current = state.record;
      if (current.stage !== RUNNING_STAGE || current.runId !== handle.runId)
        throw new WorkflowRegistryError({
          message: `Workflow run is no longer admitting jobs: ${handle.workspace}/${handle.runKey}`,
        });
      return {
        state: { ...state, record: { ...current, identities: { ...current.identities, [key]: binding } } },
        result: undefined,
      };
    });
  }

  /**
   * The current generation of a run key, rendered as the files a repair names,
   * so a run whose record listing skips as invalid can still be seen and repaired.
   */
  async inspectRunState(workspace: string, runKey: string): Promise<WorkflowRunState[]> {
    const run = await this.latest(this.resolveWorkspace(workspace), this.slugifySegment(runKey, FALLBACK_RUN_KEY));
    return run ? [await this.readRunState(run)] : [];
  }

  /**
   * Apply a person-approved repair to the current generation of a run. The repair applies only
   * to the exact state it was approved against, records an audit event holding every value it
   * replaces, and never promotes a run to running: recovery does that.
   */
  async repairRunState(repair: WorkflowRunRepairInput): Promise<WorkflowRunState> {
    const input = {
      ...repair,
      workspace: this.resolveWorkspace(repair.workspace),
      runKey: this.slugifySegment(repair.runKey, FALLBACK_RUN_KEY),
    };
    const run = await this.latest(input.workspace, input.runKey);
    const current = run ? await this.readRunState(run) : undefined;
    if (!run || !current || current.stage !== input.stage) {
      throw new WorkflowReferenceError({
        message: `Workflow run not found: ${input.workspace}/${input.stage}/${input.runKey}`,
      });
    }
    if (current.revision !== input.revision) {
      throw new WorkflowRecoveryError({
        message: `Workflow run ${input.workspace}/${input.runKey} changed since it was inspected; inspect it again before repairing.`,
      });
    }
    const removing = new Set<string>(input.remove ?? []);
    if (!removing.has(RECOVERY_ADOPTION_FILENAME) && !removing.has(RECOVERY_CLAIM_FILENAME))
      await this.refuseLiveAdoption(input);

    let record: WorkflowRunRecord | undefined;
    if (input.record !== undefined) {
      record = this.validateRunRecord(input.record, `${input.workspace}/${input.runKey}`);
      if (record.workspace !== input.workspace || record.runKey !== input.runKey) {
        throw new WorkflowConfigurationError({
          message: 'A repaired run record cannot change its workspace or run key.',
        });
      }
      if (record.runId !== undefined && record.runId !== run.runId) {
        throw new WorkflowConfigurationError({ message: 'A repaired run record cannot change its run ID.' });
      }
      if (record.stage === RUNNING_STAGE && input.stage !== RUNNING_STAGE) {
        throw new WorkflowConfigurationError({
          message: 'A repair cannot move a run into running; repair it to error, then recover it.',
        });
      }
    }

    await this.mutate(
      run.runId,
      async (state, latestRun) => {
        if (latestRun.revision !== run.revision)
          throw new WorkflowRecoveryError({
            message: `Workflow run ${input.workspace}/${input.runKey} changed since it was inspected; inspect it again before repairing.`,
          });
        const next: RegistryState = { ...state, record: record ?? state.record };
        if (removing.has(STOP_REQUEST_FILENAME)) delete next.stop;
        if (removing.has(PAUSE_REQUEST_FILENAME)) delete next.pause;
        if (removing.has(FINALIZING_FILENAME)) delete next.finalizing;
        return {
          state: next,
          event: {
            kind: 'repair',
            payload: { reason: input.reason, revision: current.revision, files: current.files },
            actor: 'person',
          },
          result: undefined,
        };
      },
      record !== undefined,
    );

    const runDir = await this.getRunDirectory(input.workspace, input.runKey);
    if (input.fix === null || removing.has(FIX_FILENAME)) await this.removeFileIfExists(resolve(runDir, FIX_FILENAME));
    else if (input.fix !== undefined)
      await writeFileAtomic(
        this.runtime.fs,
        resolve(runDir, FIX_FILENAME),
        input.fix,
        this.runtime.ioContext,
        hostPath,
      );
    if (removing.has(PROCEED_FILENAME)) await this.removeFileIfExists(resolve(runDir, PROCEED_FILENAME));
    if (removing.has(RECOVERY_CLAIM_FILENAME) || removing.has(RECOVERY_ADOPTION_FILENAME)) {
      const claim = await this.store.readClaim(this.authorityId, this.recoveryKey(input.workspace, input.runKey));
      if (claim) await this.store.releaseClaim(claim);
    }
    const repaired = await this.store.readRun(run.runId);
    return this.readRunState(repaired!);
  }

  /**
   * Apply a Help mode budget repair to a failed run: lower its spent fix cycles, rewrite lead
   * continuations, or move lead state to the run's approved revision. It takes the same revision
   * check, live recovery refusal and audit as a person-approved repair, and validates every lead
   * before it writes anything.
   */
  async helpRepairRunState(repair: WorkflowRunHelpRepairInput): Promise<WorkflowRunState> {
    const input = {
      ...repair,
      workspace: this.resolveWorkspace(repair.workspace),
      runKey: this.slugifySegment(repair.runKey, FALLBACK_RUN_KEY),
    };
    const continuations = input.continuations ?? {};
    if (input.fixLoopCycle === undefined && !Object.keys(continuations).length && !input.recomputeRevision)
      throw new WorkflowConfigurationError({
        message: 'Nothing to repair: give fixLoopCycle, continuations or recomputeRevision.',
      });
    const run = await this.latest(input.workspace, input.runKey);
    const current = run ? await this.readRunState(run) : undefined;
    if (!run || !current || current.stage !== ERROR_STAGE)
      throw new WorkflowReferenceError({
        message: `Workflow run not found: ${input.workspace}/${ERROR_STAGE}/${input.runKey}`,
      });
    if (current.revision !== input.revision) {
      throw new WorkflowRecoveryError({
        message: `Workflow run ${input.workspace}/${input.runKey} changed since it was inspected; inspect it again before repairing.`,
      });
    }
    await this.refuseLiveAdoption(input);
    const record = current.record;
    if (!record)
      throw new WorkflowConfigurationError({
        message: `The run record cannot be read (${current.recordError}); repair it with repairRun first.`,
      });
    const approvedRevision = record.configuration?.revision;
    if (input.recomputeRevision && approvedRevision === undefined)
      throw new WorkflowConfigurationError({
        message: 'This run has no approved definition revision to recompute lead state against.',
      });

    const stored = new Map((await this.store.listLeads(run.runId)).map((lead) => [lead.lead, lead]));
    const leads = new Set(Object.keys(continuations));
    if (input.recomputeRevision && !leads.size) for (const lead of stored.keys()) leads.add(lead);
    const repairs: Record<string, { prior: WorkflowLeadRecord; next: ChildLead }> = {};
    for (const lead of leads) {
      const prior = stored.get(lead);
      if (!prior) throw new WorkflowReferenceError({ message: `No managed lead state exists for lead "${lead}".` });
      let last: ChildLead;
      try {
        last = parseChildLead(prior);
      } catch (error) {
        throw new WorkflowConfigurationError({
          message: `Managed lead state for "${lead}" is unreadable; it cannot be repaired here.`,
          cause: error,
        });
      }
      const next = S.decodeUnknownSync(ChildLeadSchema)({
        ...last,
        ...(continuations[lead] === undefined ? {} : { continuations: continuations[lead] }),
        ...(input.recomputeRevision
          ? { revision: approvedRevision, ...this.reapproveCriteria(last, record, lead) }
          : {}),
      });
      repairs[lead] = { prior, next };
    }
    await this.mutate(run.runId, (state, latestRun) => {
      if (latestRun.revision !== run.revision)
        throw new WorkflowRecoveryError({
          message: `Workflow run ${input.workspace}/${input.runKey} changed since it was inspected; inspect it again before repairing.`,
        });
      const event: WorkflowEventInput = {
        kind: 'repair',
        payload: {
          reason: input.reason,
          revision: current.revision,
          files: current.files,
          leads: Object.fromEntries(Object.entries(repairs).map(([lead, repair]) => [lead, repair.prior.state])),
        },
        actor: 'help',
      };
      if (input.fixLoopCycle === undefined) return { state, event, result: undefined };
      // The record stores only a positive count; no cycles spent is the field's absence.
      const { fixLoopCycle: _spent, ...unspent } = state.record;
      return {
        state: {
          ...state,
          record: input.fixLoopCycle > 0 ? { ...unspent, fixLoopCycle: input.fixLoopCycle } : unspent,
        },
        event,
        result: undefined,
      };
    });
    // Each lead is written against the revision it was read at, so a live writer's change is never lost.
    for (const { prior, next } of Object.values(repairs)) {
      const { invocations: _kept, ...state } = next;
      await this.store.writeLead({
        runId: run.runId,
        lead: prior.lead,
        expectedRevision: prior.revision,
        state,
        invocations: [],
      });
    }
    const repaired = await this.store.readRun(run.runId);
    return this.readRunState(repaired!);
  }

  /**
   * Carry a lead's verdicts to the approved definition the way re-opening a lead does: a verdict is
   * kept only while its criterion's description, verifier and declared artifacts are unchanged.
   * The consumer still re-hashes the reviewed bytes before it trusts any of them.
   */
  private reapproveCriteria(
    state: ChildLead,
    record: WorkflowRunRecord,
    lead: string,
  ): Pick<ChildLead, 'accepted' | 'criteria' | 'definitions'> {
    const jobs = (record.configuration?.workflow as Partial<Workflow> | undefined)?.jobs;
    const criteria = jobs?.[lead]?.['acceptance-criteria'];
    if (!criteria)
      throw new WorkflowConfigurationError({
        message: `Lead job "${lead}" has no acceptance criteria in the approved definition.`,
      });
    const kept: ChildLead['criteria'] = {};
    const definitions: ChildLead['definitions'] = {};
    for (const [name, criterion] of Object.entries(criteria)) {
      definitions[name] = { description: criterion.description, verifiedBy: criterion['verified-by'] };
      const prior = state.criteria[name];
      const definition = state.definitions[name];
      const declared = criterion.artifacts ? JSON.stringify([...new Set(criterion.artifacts)].sort()) : undefined;
      const same =
        prior !== undefined &&
        definition?.description === criterion.description &&
        definition.verifiedBy === criterion['verified-by'] &&
        (!prior.manifest || declared === undefined || JSON.stringify(Object.keys(prior.manifest).sort()) === declared);
      kept[name] = same ? prior : { status: 'unchecked' };
    }
    const accepted = state.accepted && Object.values(kept).every((verdict) => verdict.status === 'checked');
    return { accepted, criteria: kept, definitions };
  }

  /** A recovery adopted by a live activation owns the run; no repair may change it underneath. */
  private async refuseLiveAdoption(run: { workspace: string; runKey: string }): Promise<void> {
    const claim = await this.store.readClaim(this.authorityId, this.recoveryKey(run.workspace, run.runKey));
    if (claim?.state !== 'adopted') return;
    const owner = this.claimOwner(claim);
    if (owner && this.isOwnerAlive(owner)) {
      const identity = owner.hostOwner ? 'a durable owner' : `process ${owner.pid}`;
      throw new WorkflowRecoveryError({
        message: `Workflow run ${run.workspace}/${run.runKey} is being recovered by ${identity}.`,
      });
    }
  }

  private async readRunState(run: WorkflowRun): Promise<WorkflowRunState> {
    const state = run.state as Partial<RegistryState>;
    const runDir = await this.getRunDirectory(run.workspaceId, run.runKey);
    const files: Record<string, string> = {};
    if (state.record !== undefined) files[RUN_RECORD_FILENAME] = `${JSON.stringify(state.record, null, 2)}\n`;
    for (const name of [FIX_FILENAME, PROCEED_FILENAME]) {
      const content = await this.readContentFile(resolve(runDir, name));
      if (content !== null) files[name] = content;
    }
    if (state.stop) files[STOP_REQUEST_FILENAME] = `${JSON.stringify(state.stop, null, 2)}\n`;
    if (state.pause) files[PAUSE_REQUEST_FILENAME] = `${JSON.stringify(state.pause, null, 2)}\n`;
    if (state.finalizing) files[FINALIZING_FILENAME] = `${JSON.stringify(state.finalizing, null, 2)}\n`;
    const claim = await this.store.readClaim(this.authorityId, this.recoveryKey(run.workspaceId, run.runKey));
    if (claim) {
      const view = this.recoveryClaimFrom(claim);
      files[RECOVERY_CLAIM_FILENAME] = `${JSON.stringify(view, null, 2)}\n`;
      if (claim.state === 'adopted')
        files[RECOVERY_ADOPTION_FILENAME] =
          `${JSON.stringify({ claimId: view.claimId, ...this.claimOwner(claim) }, null, 2)}\n`;
    }
    const revision = sha256(JSON.stringify(files));
    const stage: WorkflowStage =
      run.lifecycle === 'running' ? RUNNING_STAGE : run.lifecycle === 'completed' ? COMPLETED_STAGE : ERROR_STAGE;
    const view: WorkflowRunState = { stage, runDir, revision, files };
    if (state.record === undefined) return { ...view, recordError: 'the run record is missing' };
    try {
      const record = this.validateRunRecord(state.record, this.describe(run));
      return {
        ...view,
        stage: record.stage,
        record,
        ...(record.pid || record.hostOwner ? { pidAlive: this.isOwnerAlive(record) } : {}),
      };
    } catch (error) {
      return { ...view, recordError: error instanceof Error ? error.message : String(error) };
    }
  }

  /**
   * List the current generation of every run across all workspaces or a single workspace.
   * A session selects owner and launcher candidates; callers still check the required role.
   * An invalid newest generation hides its key rather than resurrecting an older one.
   */
  async listRuns(workspace?: string, sessionId?: string): Promise<WorkflowRunRecord[]> {
    const runs = await this.store.listRuns({
      authorityId: this.authorityId,
      ...(workspace ? { workspaceId: this.resolveWorkspace(workspace) } : {}),
      latestPerKey: true,
      ...(sessionId === undefined ? {} : { sessionId }),
    });
    const records: WorkflowRunRecord[] = [];
    for (const run of runs) {
      const record = this.tryRecord(run);
      if (record) records.push(this.inspectRunning(record, run.state as Partial<RegistryState>));
    }
    return records.sort((left, right) => this.compareRunRecordsByLatest(left, right));
  }

  /**
   * List workflow runs as a stable page sorted by latest activity first.
   */
  async listRunsPage(input: WorkflowRegistryListRunsPageInput = {}): Promise<WorkflowRegistryListRunsPage> {
    const page = input.page ?? DEFAULT_LIST_RUNS_PAGE;
    const pageSize = input.pageSize ?? DEFAULT_LIST_RUNS_PAGE_SIZE;
    const listed = await this.listRuns(input.workspace);
    const runs = input.filter ? listed.filter(input.filter) : listed;
    const total = runs.length;
    const totalPages = Math.ceil(total / pageSize);
    const startIndex = (page - 1) * pageSize;
    const items = runs.slice(startIndex, startIndex + pageSize);

    return {
      hasNextPage: page < totalPages,
      hasPreviousPage: page > 1 && total > 0,
      items,
      page,
      pageSize,
      total,
      totalPages,
    };
  }

  /**
   * Count live (non-stale) running workflows in a workspace.
   */
  async countRunningWorkflows(workspace: string): Promise<number> {
    const runs = await this.store.listRuns({
      authorityId: this.authorityId,
      workspaceId: this.resolveWorkspace(workspace),
      lifecycle: 'running',
    });
    // An unreadable record may hide a live run, so it holds a slot until repairRun fixes it.
    return runs.filter((run) => {
      const record = this.tryRecord(run);
      return !record || ((record.pid || record.hostOwner) && this.isOwnerAlive(record));
    }).length;
  }

  /**
   * Persist every dead running process in a workspace as an interrupted run.
   * The operation is idempotent and is only invoked by an explicit reconcile
   * request or before a new workflow is dispatched.
   */
  async reconcileStaleRuns(workspace?: string): Promise<WorkflowRunRecord[]> {
    const runs = await this.store.listRuns({
      authorityId: this.authorityId,
      ...(workspace ? { workspaceId: this.resolveWorkspace(workspace) } : {}),
      lifecycle: 'running',
    });
    const reconciled: WorkflowRunRecord[] = [];
    for (const run of runs) {
      const record = this.tryRecord(run);
      if (record && this.inspectRunning(record).stale)
        reconciled.push(await this.reconcileStaleRunningRecord(run.workspaceId, run.runKey));
    }
    return reconciled;
  }

  /** Reconcile only the dead run of the recorded owner and generation. */
  async reconcileStaleRun(
    record: Pick<WorkflowRunRecord, 'workspace' | 'runKey' | 'runId'>,
    ownerSessionId: string | undefined,
  ): Promise<WorkflowRunRecord> {
    return this.reconcileStaleRunningRecord(record.workspace, record.runKey, { runId: record.runId, ownerSessionId });
  }

  /** A person's Stop remains terminal even when the owning process is already gone. */
  async requestStaleStop(
    workspace: string,
    runKey: string,
    reason: string | undefined,
    expectedRunId: string,
    ownerSessionId: string,
  ): Promise<WorkflowStopRequest> {
    const request: WorkflowStopRequest = {
      reason: reason?.trim() || undefined,
      requestedAt: new Date().toISOString(),
      runId: expectedRunId,
      schemaVersion: 1,
    };
    await this.reconcileStaleRunningRecord(
      this.resolveWorkspace(workspace),
      this.slugifySegment(runKey, FALLBACK_RUN_KEY),
      {
        runId: expectedRunId,
        ownerSessionId,
        stop: request,
      },
    );
    return request;
  }

  /** A launcher's Stop remains terminal on a stale dead-owner run it handed off. */
  async requestLauncherStaleStop(
    workspace: string,
    runKey: string,
    reason: string | undefined,
    expectedRunId: string,
    launcherSessionId: string,
  ): Promise<WorkflowStopRequest> {
    const request: WorkflowStopRequest = {
      reason: reason?.trim() || undefined,
      requestedAt: new Date().toISOString(),
      runId: expectedRunId,
      schemaVersion: 1,
    };
    await this.reconcileStaleRunningRecord(
      this.resolveWorkspace(workspace),
      this.slugifySegment(runKey, FALLBACK_RUN_KEY),
      {
        runId: expectedRunId,
        launcherSessionId,
        stop: request,
      },
    );
    return request;
  }

  /** Hide every generation of a run key from history and delete its content. Evidence rows stay. */
  async deleteRun(
    record: Pick<WorkflowRunRecord, 'workspace' | 'runKey'>,
    options?: { expectedRunId?: string },
  ): Promise<void> {
    const workspace = this.resolveWorkspace(record.workspace);
    const runKey = this.slugifySegment(record.runKey, FALLBACK_RUN_KEY);
    const invocation = this.runtime.invocation ?? createUnmountedWorkflowInvocation();
    return runWorkflowBoundary(
      invocation,
      'registry.delete_run',
      this.writeCoordinator(
        options?.expectedRunId ?? `${workspace}/${runKey}`,
        workflowPromise(async () => {
          const runs = (await this.store.listRuns({ authorityId: this.authorityId, workspaceId: workspace })).filter(
            (run) => run.runKey === runKey,
          );
          if (options?.expectedRunId !== undefined) {
            const latest = runs[0];
            if (latest === undefined || latest.runId !== options.expectedRunId) {
              throw new WorkflowRegistryError({ message: 'Workflow run identity has changed.' });
            }
          }
          if (runs.some((run) => run.lifecycle === 'running'))
            throw new WorkflowRegistryError({
              message: `A running workflow cannot be deleted: ${workspace}/${runKey}`,
            });
          for (const run of runs) await this.store.tombstoneRun(run.runId);
          getOrThrow(
            await this.runtime.fs.remove(
              await this.getRunDirectory(workspace, runKey),
              { recursive: true, force: true },
              this.runtime.ioContext,
            ),
          );
        }),
      ),
    );
  }

  /**
   * Mark a running record whose owner is gone as stale for status displays,
   * without changing it, so a read-only query never destroys its failure metadata.
   */
  private inspectRunning(record: WorkflowRunRecord, state?: Partial<RegistryState>): WorkflowRunRecord {
    if (record.stage !== RUNNING_STAGE) {
      return record;
    }
    if ((record.pid || record.hostOwner) && !this.isOwnerAlive(record)) {
      return {
        ...record,
        effectiveOutcome: 'interrupted',
        effectiveStage: ERROR_STAGE,
        stale: true,
        // A durable host names the step it cannot vouch for; finalization (reconcileStaleRunningRecord) records the same.
        staleReason:
          this.runtime.workflowHost.durable?.interruptionReason?.(record.runKey) ??
          `${STALE_RUNNING_ERROR_PREFIX}: pid ${record.pid}`,
      };
    }
    if (record.runId !== undefined && state !== undefined && this.currentStop(state as RegistryState, record.runId)) {
      return { ...record, stopping: true };
    }
    return record;
  }

  /**
   * Convert a stale running record into an interrupted error record when its
   * recorded owner is no longer alive.
   */
  private async reconcileStaleRunningRecord(
    workspace: string,
    runKey: string,
    expected?: {
      runId?: string;
      ownerSessionId?: string | undefined;
      launcherSessionId?: string;
      stop?: WorkflowStopRequest;
    },
  ): Promise<WorkflowRunRecord> {
    const run = await this.latest(workspace, runKey);
    if (!run || run.lifecycle !== 'running') {
      if (expected?.stop)
        throw new WorkflowRegistryError({ message: `Workflow run is no longer controllable: ${workspace}/${runKey}` });
      if (!run) throw new WorkflowReferenceError({ message: `Running workflow not found: ${workspace}/${runKey}` });
      return this.validateRunRecord(this.stateOf(run).record, this.describe(run));
    }
    return this.mutate(run.runId, (state) => {
      const currentRecord = state.record;
      if (
        expected !== undefined &&
        (currentRecord.runId !== expected.runId ||
          ('ownerSessionId' in expected && workflowRunOwner(currentRecord) !== expected.ownerSessionId) ||
          ('launcherSessionId' in expected && workflowRunLauncher(currentRecord) !== expected.launcherSessionId))
      ) {
        if (expected.stop)
          throw new WorkflowRegistryError({ message: `Workflow run ownership changed: ${workspace}/${runKey}` });
        return { result: currentRecord };
      }
      if (!(currentRecord.pid || currentRecord.hostOwner) || this.isOwnerAlive(currentRecord)) {
        if (expected?.stop)
          throw new WorkflowRegistryError({
            message: `Workflow process is not known to be dead: ${workspace}/${runKey}`,
          });
        return { result: currentRecord };
      }
      if (currentRecord.stage !== RUNNING_STAGE) {
        if (expected?.stop)
          throw new WorkflowRegistryError({
            message: `Workflow run is no longer controllable: ${workspace}/${runKey}`,
          });
        return { result: currentRecord };
      }

      const interruption = this.runtime.workflowHost.durable?.interruptionReason?.(currentRecord.runKey);
      const stoppedByUser =
        Boolean(expected?.stop) || (currentRecord.runId !== undefined && this.currentStop(state, currentRecord.runId));
      const finalRecord: WorkflowRunRecord = {
        ...currentRecord,
        errorMessage: interruption ?? `${STALE_RUNNING_ERROR_PREFIX}: pid ${currentRecord.pid}`,
        exitCode: INTERRUPTED_EXIT_CODE,
        failedJob: currentRecord.executionCursor?.job ?? currentRecord.failedJob,
        finishedAt: new Date().toISOString(),
        outcome: 'interrupted',
        stage: ERROR_STAGE,
        ...(stoppedByUser ? { stoppedByUser: true } : {}),
        ...(expected?.stop || interruption ? { resume: undefined } : {}),
      };
      const { finalizing: _finalizing, ...rest } = state;
      return {
        state: { ...rest, record: finalRecord, ...(expected?.stop ? { stop: expected.stop } : {}) },
        event: {
          kind: 'finalized',
          payload: { stage: ERROR_STAGE, outcome: 'interrupted', stale: true, stopped: Boolean(expected?.stop) },
        },
        result: finalRecord,
      };
    });
  }

  /**
   * Read, change and compare-and-set one generation's state. Concurrent writers in this
   * process queue per run; writers in other processes are ordered by the run's revision.
   */
  private async mutate<T>(
    runId: string,
    apply: (state: RegistryState, run: WorkflowRun) => Mutation<T> | Promise<Mutation<T>>,
    /** Hand an unreadable record to `apply` as stored, so a repair can replace it; the write is still validated. */
    acceptInvalidRecord = false,
  ): Promise<T> {
    const invocation = this.runtime.invocation ?? createUnmountedWorkflowInvocation();
    return runWorkflowBoundary(
      invocation,
      'registry.mutate',
      this.writeCoordinator(
        runId,
        workflowPromise(async () => {
          for (let attempt = 0; ; attempt++) {
            const durable = this.runtime.workflowHost.durable;
            durable?.assertOwnership();
            const run = await this.ownRun(runId);
            if (!run) throw new WorkflowReferenceError({ message: `Workflow run not found: ${runId}` });
            const state = this.stateOf(run);
            try {
              state.record = this.validateRunRecord(state.record, this.describe(run));
            } catch (error) {
              if (!acceptInvalidRecord || !(error instanceof InvalidWorkflowRunRecordError)) throw error;
            }
            const change = await apply(state, run);
            if (!change.state) return change.result;
            const next = change.state;
            next.record = this.validateRunRecord(next.record, this.describe(run));
            const terminal = next.record.stage !== RUNNING_STAGE;
            if (terminal && next.archivedProgress === undefined) {
              const progress = await readWorkflowProgress(this.store, runId);
              next.archivedProgress = progress.filter(
                (event) => Date.parse(event.at) >= Date.parse(next.record.startedAt),
              );
            }
            if (!terminal) await durable?.setRunActive?.(runId, true);
            try {
              await this.store.updateRun({
                runId,
                expectedRevision: run.revision,
                fence: await this.fence(),
                lifecycle: lifecycleOf(next.record),
                state: next as unknown as WorkflowJsonObject,
                ...(change.event ? { event: change.event } : {}),
              });
            } catch (error) {
              if (isRevisionConflict(error) && attempt < MAX_REVISION_RETRIES) continue;
              throw error;
            }
            if (terminal) await durable?.setRunActive?.(runId, false);
            this.notify(runId);
            return change.result;
          }
        }),
      ),
    );
  }

  private notify(runId: string): void {
    this.deliver(runId, [...this.coordinator.getListeners(this.store, runId)]);
  }

  private deliver(runId: string, listeners: Array<() => void>): void {
    for (const listener of listeners) {
      try {
        listener();
      } catch (error) {
        // A listener only wakes its waiter; its failure cannot undo the committed write.
        const message = error instanceof Error ? error.message : String(error);
        this.runtime.workflowHost.writeStderr(`Workflow run ${runId} listener failed: ${message}\n`);
      }
    }
  }

  private async ownRun(runId: string): Promise<WorkflowRun | undefined> {
    const run = await this.store.readRun(runId);
    return run?.authorityId === this.authorityId ? run : undefined;
  }

  private async latest(workspace: string, runKey: string): Promise<WorkflowRun | undefined> {
    return this.store.latestRun({ authorityId: this.authorityId, workspaceId: workspace, runKey });
  }

  private async requireLiveRunning(
    workspace: string | undefined,
    runKey: string,
    expectedRunId: string,
  ): Promise<WorkflowRun> {
    const resolvedWorkspace = this.resolveWorkspace(workspace);
    const resolvedRunKey = this.slugifySegment(runKey, FALLBACK_RUN_KEY);
    const run = await this.latest(resolvedWorkspace, resolvedRunKey);
    if (!run || run.lifecycle !== 'running')
      throw new WorkflowReferenceError({ message: `Running workflow not found: ${resolvedWorkspace}/${runKey}` });
    const record = this.inspectRunning(this.validateRunRecord(this.stateOf(run).record, this.describe(run)));
    if (record.runId !== expectedRunId) {
      throw new WorkflowRegistryError({ message: `Workflow run ownership changed: ${resolvedWorkspace}/${runKey}` });
    }
    if (record.stale) {
      throw new WorkflowRegistryError({
        message: record.staleReason ?? `Running workflow is stale: ${resolvedWorkspace}/${runKey}`,
      });
    }
    return run;
  }

  private assertControllable(state: RegistryState, runId: string, run: WorkflowRun): void {
    if (state.record.stage !== RUNNING_STAGE || state.record.runId !== runId) {
      throw new WorkflowRegistryError({ message: `Workflow run ownership changed: ${run.workspaceId}/${run.runKey}` });
    }
  }

  private currentStop(state: RegistryState, runId: string): boolean {
    return state.stop?.schemaVersion === 1 && state.stop.runId === runId;
  }

  private currentPause(state: RegistryState, runId: string): WorkflowPauseRequest | WorkflowResumeRequest | undefined {
    return state.pause?.runId === runId ? state.pause : undefined;
  }

  private stateOf(run: WorkflowRun): RegistryState {
    return structuredClone(run.state) as unknown as RegistryState;
  }

  private tryRecord(run: WorkflowRun): WorkflowRunRecord | undefined {
    const result = S.decodeUnknownResult(WorkflowRunRecordSchema)((run.state as Partial<RegistryState>).record);
    return result._tag === 'Success' ? result.success : undefined;
  }

  private describe(run: WorkflowRun): string {
    return `${run.workspaceId}/${run.runKey}#${run.generation}`;
  }

  private async handleFor(record: WorkflowRunRecord): Promise<WorkflowRunHandle> {
    const runDir = await this.getRunDirectory(record.workspace, record.runKey);
    return {
      changelogPath: resolve(runDir, CHANGELOG_FILENAME),
      contextPath: resolve(runDir, CONTEXT_FILENAME),
      displayName: record.displayName,
      runDir,
      runId: record.runId!,
      runKey: record.runKey,
      workspace: record.workspace,
    };
  }

  private async readContentFile(path: string): Promise<string | null> {
    try {
      return getOrThrow(await this.runtime.fs.readTextFile(path, this.runtime.ioContext));
    } catch (error) {
      if (['ENOENT', 'not_found'].includes(String((error as { code?: string }).code))) return null;
      throw error;
    }
  }

  /**
   * Order runs by latest activity across all stages.
   */
  private compareRunRecordsByLatest(left: WorkflowRunRecord, right: WorkflowRunRecord): number {
    const leftTimestamp = left.finishedAt ?? left.startedAt;
    const rightTimestamp = right.finishedAt ?? right.startedAt;
    const timeDifference = rightTimestamp.localeCompare(leftTimestamp);
    if (timeDifference !== 0) {
      return timeDifference;
    }

    const workspaceDifference = left.workspace.localeCompare(right.workspace);
    if (workspaceDifference !== 0) {
      return workspaceDifference;
    }

    return left.runKey.localeCompare(right.runKey);
  }

  /**
   * Validate the persisted run record shape before returning it to callers.
   */
  private validateRunRecord(value: unknown, source: string): WorkflowRunRecord {
    const result = S.decodeUnknownResult(WorkflowRunRecordSchema)(value);
    if (result._tag === 'Failure') {
      throw new InvalidWorkflowRunRecordError({ recordPath: source, reason: result.failure.message });
    }
    return result.success;
  }

  /**
   * The content root of every generation of one run key.
   */
  private async getRunDirectory(workspace: string, runKey: string): Promise<string> {
    const legacy = resolve(this.homeDir, WORKSPACES_DIRNAME, workspace, RUNS_DIRNAME, runKey);
    // Only a session's registry home (`<artifact folder>/workflow`) has an artifact folder to write into.
    if (workflowHomeOwner(this.homeDir) === undefined) return legacy;
    // A run key whose content already sits in the old layout keeps it, so earlier generations stay readable.
    if ((await this.runtime.fs.fileInfo(legacy, this.runtime.ioContext)).ok) return legacy;
    return resolve(dirname(this.homeDir), ARTIFACT_RUNS_DIRNAME, workspace, runKey);
  }

  /**
   * Directory holding a run's content, derived from a listed record.
   */
  runDirectoryFor(record: Pick<WorkflowRunRecord, 'runKey' | 'workspace'>): Promise<string> {
    return this.getRunDirectory(record.workspace, record.runKey);
  }

  /** Records job and step transitions for one generation of a run. */
  progressFor(runId: string | undefined): WorkflowProgressService {
    return new WorkflowProgressService(
      runId
        ? {
            store: this.store,
            runId,
            onRecorded: () => this.notify(runId),
            reportFailure: (message) => this.runtime.workflowHost.writeStderr(message),
          }
        : undefined,
    );
  }

  /** A run's progress, its earlier generations first. A record without a run ID has none. */
  async readProgress(runId: string | undefined): Promise<WorkflowProgressEvent[]> {
    return runId ? readWorkflowProgress(this.store, runId) : [];
  }

  /** What a run recorded since `cursor`. */
  async readProgressFrom(runId: string | undefined, cursor?: WorkflowProgressCursor): Promise<WorkflowProgressTail> {
    return runId ? readWorkflowProgressFrom(this.store, runId, cursor) : { events: [], cursor: cursor ?? {} };
  }

  /**
   * The directory every run's content lives under.
   */
  workspacesDirectory(): string {
    return resolve(this.homeDir, WORKSPACES_DIRNAME);
  }

  /**
   * Remove a file when present without masking other filesystem failures.
   */
  private async removeFileIfExists(path: string): Promise<void> {
    try {
      getOrThrow(await this.runtime.fs.remove(path, undefined, this.runtime.ioContext));
    } catch (error) {
      if (!['ENOENT', 'not_found'].includes(String((error as { code?: string }).code))) {
        throw error;
      }
    }
  }

  /**
   * Normalize a user-supplied workspace or run name into a safe directory key.
   */
  private slugifySegment(value: string, fallback: string): string {
    const normalized = value
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, SLUG_SEPARATOR)
      .replace(/^-+|-+$/g, '');

    return normalized || fallback;
  }

  private isOwnerAlive(value: { pid?: number; hostOwner?: WorkflowHostOwner }): boolean {
    const durable = this.runtime.workflowHost.durable;
    if (durable) return value.hostOwner !== undefined && durable.isOwnerAlive(value.hostOwner);
    // A native host cannot establish liveness of a durable owner.
    if (value.hostOwner !== undefined) return true;
    return value.pid !== undefined && this.isProcessAlive(value.pid);
  }

  /** Check whether a locally tracked native process still exists. */
  private isProcessAlive(pid: number): boolean {
    try {
      this.runtime.workflowHost.signal(pid, 0);
      return true;
    } catch (error) {
      const code = errnoCode(error);
      if (code === 'ESRCH') {
        return false;
      }
      if (code === 'EPERM') {
        return true;
      }
      throw error;
    }
  }
}
