import type { ScopedPoDbNamespace, ScopedPoDbTransaction } from '@agimon-ai/po-db';
import { and, eq, inArray, sql, type SQL } from 'drizzle-orm';
import { Effect, Layer } from 'effect';

import { WorkflowExecutionError } from '../../dataTypes/WorkflowExecutionError';
import { WorkflowStoreError } from '../../dataTypes/WorkflowStoreError';
import { WorkflowStore } from '../workflowLayers';
import type { WorkflowModel } from './model';
import type {
  AcquireClaimInput,
  AdmitAttemptInput,
  AdmitAttemptResult,
  AdmitRunInput,
  AdmitRunRejection,
  AdmitRunResult,
  CommitArtifactVersionInput,
  CreateDynamicRunInput,
  LatestRunInput,
  ListRunsInput,
  RecordOutcomeResult,
  ReserveAdmissionInput,
  UpdateDynamicRunInput,
  UpdateRunInput,
  WorkflowAdmissionIntentRecord,
  WorkflowArtifactReference,
  WorkflowArtifactVersion,
  WorkflowArtifactWriter,
  WorkflowAssignmentRecord,
  WorkflowAttempt,
  WorkflowAttemptState,
  WorkflowClaim,
  WorkflowClaimRef,
  WorkflowDynamicRun,
  WorkflowDynamicStatus,
  WorkflowDynamicStep,
  WorkflowDynamicStepKey,
  WorkflowEvent,
  WorkflowEventInput,
  WorkflowFence,
  WorkflowJsonObject,
  WorkflowOutcome,
  WorkflowRun,
  WorkflowRunLifecycle,
  WorkflowStoreOptions,
  WorkflowStorePort,
  WorkflowInvocationRecord,
  WorkflowLeadRecord,
  WriteAssignmentInput,
  WriteLeadInput,
} from './type';

type Executor = ReturnType<typeof queries>;
type Tables = WorkflowModel['sqlite'];
type Changes<K extends keyof Tables> = { [C in keyof Tables[K]['$inferInsert']]?: Tables[K]['$inferInsert'][C] | SQL };
async function first<T>(rows: PromiseLike<T[]>): Promise<T | undefined> {
  return (await rows)[0];
}
async function affected(rows: PromiseLike<unknown[]>) {
  return (await rows).length;
}
function queries(tx: ScopedPoDbTransaction) {
  const bound = tx.query<WorkflowModel>('workflow');
  return {
    variant: bound.variant,
    tables: bound.tables,
    rows: bound.rows,
    write: bound.write,
    admissions: {
      insert: (values: Tables['admissions']['$inferInsert']) => bound.db.insert(bound.tables.admissions).values(values),
      update: (values: Changes<'admissions'>) => bound.db.update(bound.tables.admissions).set(values),
    },
    runs: {
      insert: (values: Tables['runs']['$inferInsert']) => bound.db.insert(bound.tables.runs).values(values),
      ordered: (where: SQL | undefined, order: SQL) =>
        bound.db.select().from(bound.tables.runs).where(where).orderBy(order),
      select: () => bound.db.select().from(bound.tables.runs),
      update: (values: Changes<'runs'>) => bound.db.update(bound.tables.runs).set(values),
    },
    claims: {
      select: () => bound.db.select().from(bound.tables.claims),
      update: (values: Changes<'claims'>) => bound.db.update(bound.tables.claims).set(values),
      delete: () => bound.db.delete(bound.tables.claims),
    },
    attempts: {
      select: () => bound.db.select().from(bound.tables.attempts),
      update: (values: Changes<'attempts'>) => bound.db.update(bound.tables.attempts).set(values),
      insert: (values: Tables['attempts']['$inferInsert']) => bound.db.insert(bound.tables.attempts).values(values),
    },
    events: {
      select: () => bound.db.select().from(bound.tables.events),
      ordered: (where: SQL | undefined, order: SQL) =>
        bound.db.select().from(bound.tables.events).where(where).orderBy(order),
      insert: (values: Tables['events']['$inferInsert']) => bound.db.insert(bound.tables.events).values(values),
    },
    leads: {
      select: () => bound.db.select().from(bound.tables.leads),
      update: (values: Changes<'leads'>) => bound.db.update(bound.tables.leads).set(values),
    },
    invocations: {
      update: (values: Changes<'invocations'>) => bound.db.update(bound.tables.invocations).set(values),
    },
    artifact_versions: {
      select: () => bound.db.select().from(bound.tables.artifact_versions),
      update: (values: Changes<'artifact_versions'>) => bound.db.update(bound.tables.artifact_versions).set(values),
    },
    assignments: {
      select: () => bound.db.select().from(bound.tables.assignments),
    },
    dynamic_runs: {
      select: () => bound.db.select().from(bound.tables.dynamic_runs),
      ordered: (where: SQL | undefined, order: SQL) =>
        bound.db.select().from(bound.tables.dynamic_runs).where(where).orderBy(order),
      update: (values: Changes<'dynamic_runs'>) => bound.db.update(bound.tables.dynamic_runs).set(values),
    },
    dynamic_steps: {
      select: () => bound.db.select().from(bound.tables.dynamic_steps),
      ordered: (where: SQL | undefined, order: SQL) =>
        bound.db.select().from(bound.tables.dynamic_steps).where(where).orderBy(order),
      update: (values: Changes<'dynamic_steps'>) => bound.db.update(bound.tables.dynamic_steps).set(values),
      delete: () => bound.db.delete(bound.tables.dynamic_steps),
    },
  };
}

const RUNNING: WorkflowRunLifecycle = 'running';
const DEFAULT_EVENT_PAGE = 500;

interface RunRow {
  run_id: string;
  authority_id: string;
  workspace_id: string;
  run_key: string;
  lineage_id: string;
  generation: number;
  owner_session_id: string;
  lifecycle: string;
  active: number;
  revision: number;
  configuration: string;
  context: string;
  state: string;
  created_at: number;
  updated_at: number;
  tombstoned_at: number | null;
}

interface AdmissionRow {
  admission_id: string;
  request_hash: string;
  run_id: string | null;
  rejection: string | null;
}

interface ClaimRow {
  authority_id: string;
  resource_key: string;
  purpose: string;
  acquisition_id: string;
  owner: string;
  fence: number;
  state: string;
  expires_at: number;
  run_id: string | null;
  expected_revision: number | null;
  detail: string | null;
}

interface AttemptRow {
  attempt_id: string;
  run_id: string;
  job: string;
  matrix_index: number | null;
  step: string;
  retry: number;
  child_invocation_id: string | null;
  state: string;
  session_id: string | null;
  outcome: string | null;
  allowed_restart_targets: string;
  execution_ref: string | null;
  wait: string | null;
  resume_epoch: number;
  result: string | null;
  nudges: number;
}

interface EventRow {
  run_id: string;
  sequence: number;
  kind: string;
  payload: string;
  operation_key: string | null;
  actor: string | null;
  created_at: number;
}

interface LeadRow {
  lineage_id: string;
  lead_key: string;
  run_id: string;
  revision: number;
  state: string;
  accepted_attempt_id: string | null;
}

interface ArtifactVersionRow {
  version_id: string;
  run_id: string;
  path: string;
  seq: number;
  sha: string;
  size: number;
  mtime_ms: number | null;
  object_key: string | null;
  writer: string;
  created_at: number;
  swept_at: number | null;
}

interface AssignmentRow {
  assignment_id: string;
  invocation_id: string;
  job: string;
  descriptor: string;
  descriptor_hash: string;
  created_at: number;
}

function jsonObject(text: string, column: string): WorkflowJsonObject {
  const value: unknown = JSON.parse(text);
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new WorkflowStoreError({
      code: 'WORKFLOW_STORE_INVALID_ROW',
      message: `Persisted workflow ${column} is not a JSON object.`,
    });
  }
  return value as WorkflowJsonObject;
}

function optionalObject(text: string | null, column: string): WorkflowJsonObject | undefined {
  return text === null ? undefined : jsonObject(text, column);
}

function runFrom(row: RunRow): WorkflowRun {
  return {
    runId: row.run_id,
    authorityId: row.authority_id,
    workspaceId: row.workspace_id,
    runKey: row.run_key,
    lineageId: row.lineage_id,
    generation: row.generation,
    ownerSessionId: row.owner_session_id,
    lifecycle: row.lifecycle as WorkflowRunLifecycle,
    revision: row.revision,
    configuration: jsonObject(row.configuration, 'configuration'),
    context: jsonObject(row.context, 'context'),
    state: jsonObject(row.state, 'state'),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(row.tombstoned_at === null ? {} : { tombstonedAt: row.tombstoned_at }),
  };
}

function claimFrom(row: ClaimRow): WorkflowClaim {
  return {
    authorityId: row.authority_id,
    resourceKey: row.resource_key,
    purpose: row.purpose,
    acquisitionId: row.acquisition_id,
    owner: row.owner,
    fence: row.fence,
    state: row.state as WorkflowClaim['state'],
    expiresAt: row.expires_at,
    ...(row.run_id === null ? {} : { runId: row.run_id }),
    ...(row.expected_revision === null ? {} : { expectedRevision: row.expected_revision }),
    ...(row.detail === null ? {} : { detail: jsonObject(row.detail, 'claim detail') }),
  };
}

/** Field order is fixed so equal outcomes serialize identically. */
function outcomeJson(outcome: WorkflowOutcome): string {
  switch (outcome.kind) {
    case 'complete':
      return JSON.stringify({ kind: outcome.kind, summary: outcome.summary ?? null });
    case 'fail':
      return JSON.stringify({ kind: outcome.kind, reason: outcome.reason });
    case 'fix':
      return JSON.stringify({ kind: outcome.kind, restartFrom: outcome.restartFrom, reason: outcome.reason });
  }
}

function outcomeFrom(text: string | null): WorkflowOutcome | undefined {
  if (text === null) return undefined;
  const value = jsonObject(text, 'outcome') as {
    kind: string;
    summary?: string | null;
    reason?: string;
    restartFrom?: string;
  };
  if (value.kind === 'complete') return { kind: 'complete', ...(value.summary ? { summary: value.summary } : {}) };
  if (value.kind === 'fail') return { kind: 'fail', reason: String(value.reason) };
  return { kind: 'fix', restartFrom: String(value.restartFrom), reason: String(value.reason) };
}

function attemptFrom(row: AttemptRow): WorkflowAttempt {
  const outcome = outcomeFrom(row.outcome);
  const executionRef = optionalObject(row.execution_ref, 'execution reference');
  const wait = optionalObject(row.wait, 'wait');
  const result = optionalObject(row.result, 'result');
  return {
    attemptId: row.attempt_id,
    runId: row.run_id,
    job: row.job,
    ...(row.matrix_index === null ? {} : { matrixIndex: row.matrix_index }),
    step: row.step,
    retry: row.retry,
    ...(row.child_invocation_id === null ? {} : { childInvocationId: row.child_invocation_id }),
    state: row.state as WorkflowAttemptState,
    ...(row.session_id === null ? {} : { sessionId: row.session_id }),
    ...(outcome ? { outcome } : {}),
    allowedRestartTargets: JSON.parse(row.allowed_restart_targets) as string[],
    ...(executionRef ? { executionRef } : {}),
    ...(wait ? { wait } : {}),
    resumeEpoch: row.resume_epoch,
    nudges: row.nudges,
    ...(result ? { result } : {}),
  };
}

function artifactVersionFrom(row: ArtifactVersionRow): WorkflowArtifactVersion {
  return {
    versionId: row.version_id,
    runId: row.run_id,
    path: row.path,
    seq: row.seq,
    sha: row.sha,
    size: row.size,
    ...(row.mtime_ms === null ? {} : { mtimeMs: row.mtime_ms }),
    ...(row.object_key === null ? {} : { objectKey: row.object_key }),
    writer: jsonObject(row.writer, 'artifact writer') as WorkflowArtifactWriter,
    createdAt: row.created_at,
    swept: row.swept_at !== null,
  };
}

interface DynamicRunRow {
  record_id: string;
  authority_id: string;
  owner_session_id: string;
  source: string;
  source_hash: string;
  status: string;
  state: string;
  revision: number;
}

interface DynamicStepRow {
  record_id: string;
  ordinal: number;
  path: string;
  call_kind: string;
  call_index: number;
  prompt_hash: string | null;
  result: string | null;
  state: string;
}

function dynamicRunFrom(row: DynamicRunRow): WorkflowDynamicRun {
  return {
    recordId: row.record_id,
    authorityId: row.authority_id,
    ownerSessionId: row.owner_session_id,
    source: row.source,
    sourceHash: row.source_hash,
    status: row.status as WorkflowDynamicStatus,
    state: jsonObject(row.state, 'dynamic workflow state'),
    revision: row.revision,
  };
}

function dynamicStepFrom(row: DynamicStepRow): WorkflowDynamicStep {
  return {
    recordId: row.record_id,
    ordinal: row.ordinal,
    path: row.path,
    kind: row.call_kind as WorkflowDynamicStep['kind'],
    callIndex: row.call_index,
    state: row.state as WorkflowDynamicStep['state'],
    ...(row.prompt_hash === null ? {} : { promptHash: row.prompt_hash }),
    ...(row.result === null ? {} : { result: JSON.parse(row.result) as unknown }),
  };
}

function assignmentFrom(row: AssignmentRow): WorkflowAssignmentRecord {
  return {
    assignmentId: row.assignment_id,
    invocationId: row.invocation_id,
    job: row.job,
    descriptor: jsonObject(row.descriptor, 'assignment descriptor'),
    createdAt: row.created_at,
  };
}

/** Key order is fixed, so equal descriptors compare equal however they were built. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (typeof value === 'object' && value !== null)
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`)
      .join(',')}}`;
  return JSON.stringify(value);
}

function eventFrom(row: EventRow): WorkflowEvent {
  return {
    runId: row.run_id,
    sequence: row.sequence,
    kind: row.kind,
    payload: jsonObject(row.payload, 'event payload'),
    ...(row.operation_key === null ? {} : { operationKey: row.operation_key }),
    ...(row.actor === null ? {} : { actor: row.actor }),
    createdAt: row.created_at,
  };
}

function attemptIdentityKey(input: AdmitAttemptInput): string {
  return JSON.stringify([
    input.runId,
    input.job,
    input.matrixIndex ?? null,
    input.step,
    input.retry,
    input.childInvocationId ?? null,
  ]);
}

/** One cached activation; `fence` is set once it starts, so a stale one can be dropped synchronously. */
type ProcessActivation = { started: Promise<WorkflowFence>; fence?: WorkflowFence };

/** po-db keeps it per connection, so stores and reloaded module copies on one handle share an activation. */
const ACTIVATIONS_STATE = '@agimon-ai/po-workflow/activations';
const activationKey = (authorityId: string, owner: string) => JSON.stringify([authorityId, owner]);

/**
 * Durable workflow run, admission, ownership, claim, attempt and event state in the shared Po database.
 *
 * Every mutation is one transaction and checks its preconditions inside it. Nothing here performs
 * model calls, content IO or shell work: callers record intent, run the effect outside, then settle.
 */
export class PoDbWorkflowStoreService implements WorkflowStorePort {
  private readonly connection: Executor;
  readonly #namespace: ScopedPoDbNamespace;
  private readonly activations: Map<string, ProcessActivation>;
  private readonly now: () => number;
  private readonly id: () => string;

  private constructor(options: WorkflowStoreOptions) {
    this.#namespace = options.namespace;
    this.connection = queries(this.#namespace);
    this.activations = this.#namespace.sharedState(ACTIVATIONS_STATE, () => new Map<string, ProcessActivation>());
    this.now = options.now ?? Date.now;
    this.id = options.id ?? (() => crypto.randomUUID());
  }

  /** Returns the store over a database whose `workflow` namespace `usePoDb` already migrated. */
  static attach(options: WorkflowStoreOptions): PoDbWorkflowStoreService {
    return new PoDbWorkflowStoreService(options);
  }

  async currentActivation(authorityId: string, owner: string): Promise<WorkflowFence> {
    const key = activationKey(authorityId, owner);
    let activation = this.activations.get(key);
    if (!activation) {
      const entry: ProcessActivation = { started: this.activateOwner(authorityId, owner) };
      activation = entry;
      this.activations.set(key, entry);
      entry.started.then(
        (fence) => {
          entry.fence = fence;
        },
        () => {
          if (this.activations.get(key) === entry) this.activations.delete(key);
        },
      );
    }
    return activation.started;
  }

  /** Drops the cached activation `fence` came from once something else replaced it. */
  private forgetActivation(fence: WorkflowFence): void {
    const key = activationKey(fence.authorityId, fence.owner);
    if (this.activations.get(key)?.fence?.token === fence.token) this.activations.delete(key);
  }

  private transaction<T>(work: (tx: Executor) => Promise<T>): Promise<T> {
    return this.#namespace.transaction((tx) => work(queries(tx)));
  }

  async admitRun(input: AdmitRunInput): Promise<AdmitRunResult> {
    return this.transaction(async (tx) => {
      const prior = await first(
        tx.rows<AdmissionRow>(
          sql`SELECT admission_id, request_hash, run_id, rejection FROM ${tx.tables.admissions} WHERE authority_id = ${input.authorityId} AND launcher_session_id = ${input.launcherSessionId} AND attempt_id = ${input.attemptId}`,
        ),
      );
      if (prior) {
        if (prior.request_hash !== input.requestHash) return { status: 'conflict' };
        if (prior.run_id !== null) {
          return { status: 'duplicate', run: await this.requireRun(tx, prior.run_id), admissionId: prior.admission_id };
        }
        return { status: 'rejected', reason: prior.rejection as AdmitRunRejection };
      }
      const admissionId = this.id();
      const timestamp = this.now();
      const admit = (runId: string | null, rejection: AdmitRunRejection | null) =>
        tx.admissions.insert({
          admission_id: admissionId,
          authority_id: input.authorityId,
          launcher_session_id: input.launcherSessionId,
          attempt_id: input.attemptId,
          request_hash: input.requestHash,
          run_id: runId,
          rejection: rejection,
          created_at: timestamp,
        });
      const reject = async (reason: AdmitRunRejection): Promise<AdmitRunResult> => {
        await admit(null, reason);
        return { status: 'rejected', reason };
      };
      const occupied = await first(
        tx.rows<{ run_id: string }>(
          sql`SELECT run_id FROM ${tx.tables.runs} WHERE authority_id = ${input.authorityId} AND workspace_id = ${input.workspaceId} AND run_key = ${input.runKey} AND active = 1`,
        ),
      );
      if (occupied) return reject('occupied');
      if (input.maxActive !== undefined) {
        const active = await first(
          tx.rows<{ count: number }>(
            sql`SELECT COUNT(*) AS count FROM ${tx.tables.runs} WHERE authority_id = ${input.authorityId} AND workspace_id = ${input.workspaceId} AND active = 1`,
          ),
        );
        if ((active?.count ?? 0) >= input.maxActive) return reject('capacity');
      }
      const latest = await first(
        tx.rows<Pick<RunRow, 'run_id' | 'lineage_id' | 'generation' | 'lifecycle' | 'tombstoned_at'>>(
          sql`SELECT run_id, lineage_id, generation, lifecycle, tombstoned_at FROM ${tx.tables.runs} WHERE authority_id = ${input.authorityId} AND workspace_id = ${input.workspaceId} AND run_key = ${input.runKey} ORDER BY generation DESC LIMIT 1`,
        ),
      );
      if (input.recovery) {
        const { resourceKey, claimId, previousRunId, fence } = input.recovery;
        if (
          latest?.run_id !== previousRunId ||
          latest.lifecycle !== 'failed' ||
          latest.tombstoned_at !== null ||
          fence.authorityId !== input.authorityId ||
          !(await this.fenceIsCurrent(tx, fence))
        )
          return reject('recovery-changed');
        const claim = await first(
          tx.rows<{ acquisition_id: string }>(
            sql`SELECT acquisition_id FROM ${tx.tables.claims} WHERE authority_id = ${input.authorityId} AND resource_key = ${resourceKey} AND acquisition_id = ${claimId} AND run_id = ${previousRunId} AND state = 'adopted' AND owner = ${fence.owner} AND fence = ${fence.fence}`,
          ),
        );
        if (!claim) return reject('recovery-changed');
      }
      const run: WorkflowRun = {
        runId: input.runId ?? this.id(),
        authorityId: input.authorityId,
        workspaceId: input.workspaceId,
        runKey: input.runKey,
        lineageId: latest?.lineage_id ?? this.id(),
        generation: (latest?.generation ?? 0) + 1,
        ownerSessionId: input.ownerSessionId,
        lifecycle: RUNNING,
        revision: 1,
        configuration: input.configuration,
        context: input.context ?? {},
        state: input.state ?? {},
        createdAt: timestamp,
        updatedAt: timestamp,
      };
      await tx.runs.insert({
        run_id: run.runId,
        authority_id: run.authorityId,
        workspace_id: run.workspaceId,
        run_key: run.runKey,
        lineage_id: run.lineageId,
        generation: run.generation,
        owner_session_id: run.ownerSessionId,
        launcher_session_id: input.runLauncherSessionId ?? null,
        lifecycle: run.lifecycle,
        active: 1,
        revision: run.revision,
        configuration: JSON.stringify(run.configuration),
        context: JSON.stringify(run.context),
        state: JSON.stringify(run.state),
        created_at: timestamp,
        updated_at: timestamp,
      });
      await admit(run.runId, null);
      await this.append(tx, run.runId, { kind: 'admitted', payload: { generation: run.generation } });
      return { status: 'admitted', run, admissionId };
    });
  }

  async readRun(runId: string): Promise<WorkflowRun | undefined> {
    const row = await first(this.connection.runs.select().where(sql`run_id = ${runId}`));
    return row ? runFrom(row) : undefined;
  }

  async readRunsById(authorityId: string, ids: readonly string[]): Promise<WorkflowRun[]> {
    const runs: WorkflowRun[] = [];
    const table = this.connection.tables.runs;
    // Bound both the parameter count and the number of serialized states per query.
    for (let offset = 0; offset < ids.length; offset += 128) {
      const rows = await this.connection.runs
        .select()
        .where(and(eq(table.authority_id, authorityId), inArray(table.run_id, ids.slice(offset, offset + 128))));
      runs.push(...rows.map(runFrom));
    }
    return runs;
  }

  async readRunRevision(runId: string): Promise<number | undefined> {
    const row = await first(
      this.connection.rows<Pick<RunRow, 'revision'>>(
        sql`SELECT revision FROM ${this.connection.tables.runs} WHERE run_id = ${runId}`,
      ),
    );
    return row?.revision;
  }

  async listRuns(input: ListRunsInput): Promise<WorkflowRun[]> {
    const filters = [
      input.authorityId,
      input.workspaceId ?? null,
      input.workspaceId ?? null,
      input.lifecycle ?? null,
      input.lifecycle ?? null,
      input.includeTombstoned ? 1 : 0,
    ];
    if (!input.latestPerKey) {
      const rows = await this.connection.runs.ordered(
        sql`authority_id = ${filters[0]} AND (CAST(${filters[1]} AS TEXT) IS NULL OR workspace_id = ${filters[2]})
        AND (CAST(${filters[3]} AS TEXT) IS NULL OR lifecycle = ${filters[4]}) AND (${filters[5]} = 1 OR tombstoned_at IS NULL)
       `,
        sql`created_at DESC, generation DESC`,
      );
      return rows.map(runFrom);
    }
    if (input.sessionId !== undefined) {
      // Probe both session indexes, then check the winner across all owners for each candidate key.
      const runs = this.connection.tables.runs;
      const rows = await this.connection.rows<RunRow>(sql`SELECT r.* FROM (
        SELECT run_id FROM ${runs} WHERE authority_id = ${input.authorityId} AND owner_session_id = ${input.sessionId}
        UNION
        SELECT run_id FROM ${runs} WHERE authority_id = ${input.authorityId} AND launcher_session_id = ${input.sessionId}
      ) AS candidates JOIN ${runs} AS r ON r.run_id = candidates.run_id
      WHERE (CAST(${filters[1]} AS TEXT) IS NULL OR r.workspace_id = ${filters[2]})
        AND r.run_id = (
          SELECT w.run_id FROM ${runs} AS w
          WHERE w.authority_id = r.authority_id AND w.workspace_id = r.workspace_id AND w.run_key = r.run_key
            AND (CAST(${filters[3]} AS TEXT) IS NULL OR w.lifecycle = ${filters[4]})
            AND (${filters[5]} = 1 OR w.tombstoned_at IS NULL)
          ORDER BY w.created_at DESC, w.generation DESC, w.run_id DESC LIMIT 1
        )
      ORDER BY r.created_at DESC, r.generation DESC, r.run_id DESC`);
      return rows.map(runFrom);
    }
    // Rank by run ID alone so the window sort never carries the state blob; fetch full rows for winners only.
    const rows = await this.connection.rows<RunRow>(sql`SELECT runs.* FROM (
        SELECT run_id, ROW_NUMBER() OVER (PARTITION BY workspace_id, run_key
          ORDER BY created_at DESC, generation DESC, run_id DESC) AS row_rank
        FROM ${this.connection.tables.runs} WHERE authority_id = ${filters[0]} AND (CAST(${filters[1]} AS TEXT) IS NULL OR workspace_id = ${filters[2]})
          AND (CAST(${filters[3]} AS TEXT) IS NULL OR lifecycle = ${filters[4]}) AND (${filters[5]} = 1 OR tombstoned_at IS NULL)
      ) AS ranked
      JOIN ${this.connection.tables.runs} AS runs ON runs.run_id = ranked.run_id
      WHERE ranked.row_rank = 1
      ORDER BY runs.created_at DESC, runs.generation DESC, runs.run_id DESC`);
    return rows.map(runFrom);
  }

  async latestRun(input: LatestRunInput): Promise<WorkflowRun | undefined> {
    const row = await first(
      this.connection.runs
        .ordered(
          sql`authority_id = ${input.authorityId} AND workspace_id = ${input.workspaceId} AND run_key = ${input.runKey} AND tombstoned_at IS NULL
       `,
          sql`generation DESC`,
        )
        .limit(1),
    );
    return row ? runFrom(row) : undefined;
  }

  async listLineage(lineageId: string): Promise<WorkflowRun[]> {
    const rows = await this.connection.runs.ordered(sql`lineage_id = ${lineageId}`, sql`generation ASC`);
    return rows.map(runFrom);
  }

  async listLineageRunIds(runId: string): Promise<string[]> {
    const rows = await this.connection.rows<
      Pick<RunRow, 'run_id'>
    >(sql`SELECT l.run_id FROM ${this.connection.tables.runs} l JOIN ${this.connection.tables.runs} r ON r.lineage_id = l.lineage_id
        WHERE r.run_id = ${runId} AND l.generation <= r.generation ORDER BY l.generation ASC`);
    return rows.map((row) => row.run_id);
  }

  async listWorkspaces(authorityId: string): Promise<string[]> {
    const rows = await this.connection.rows<{ workspace_id: string }>(
      sql`SELECT DISTINCT workspace_id FROM ${this.connection.tables.runs} WHERE authority_id = ${authorityId} ORDER BY workspace_id`,
    );
    return rows.map((row) => row.workspace_id);
  }

  async listAuthorities(): Promise<string[]> {
    const rows = await this.connection.rows<{ authority_id: string }>(
      sql`SELECT DISTINCT authority_id FROM ${this.connection.tables.runs} WHERE tombstoned_at IS NULL ORDER BY authority_id`,
    );
    return rows.map((row) => row.authority_id);
  }

  async updateRun(input: UpdateRunInput): Promise<WorkflowRun> {
    return this.transaction(async (tx) => {
      const row = await this.requireRunRow(tx, input.runId);
      await this.assertRunFence(tx, row, input.fence);
      if (row.revision !== input.expectedRevision) {
        throw new WorkflowStoreError({
          code: 'WORKFLOW_STORE_REVISION_CONFLICT',
          message: 'Workflow run changed since it was read.',
          context: {
            runId: input.runId,
            expectedRevision: input.expectedRevision,
            revision: row.revision,
          },
        });
      }
      const lifecycle = input.lifecycle ?? (row.lifecycle as WorkflowRunLifecycle);
      if (row.active === 0 && lifecycle === RUNNING) {
        throw new WorkflowStoreError({
          code: 'WORKFLOW_STORE_INVALID_STATE',
          message: 'A finished run cannot run again; admit a new generation.',
          context: {
            runId: input.runId,
          },
        });
      }
      await tx.runs
        .update({
          lifecycle: lifecycle,
          active: lifecycle === RUNNING ? 1 : 0,
          revision: sql`revision + 1`,
          context: input.context ? JSON.stringify(input.context) : row.context,
          state: input.state ? JSON.stringify(input.state) : row.state,
          updated_at: this.now(),
        })
        .where(sql`run_id = ${input.runId}`);
      if (input.event) await this.append(tx, input.runId, input.event);
      return this.requireRun(tx, input.runId);
    });
  }

  async tombstoneRun(runId: string): Promise<void> {
    await this.transaction(async (tx) => {
      const row = await this.requireRunRow(tx, runId);
      if (row.active === 1) {
        throw new WorkflowStoreError({
          code: 'WORKFLOW_STORE_INVALID_STATE',
          message: 'A running workflow cannot be removed from history.',
          context: {
            runId,
          },
        });
      }
      await tx.runs.update({ tombstoned_at: this.now() }).where(sql`run_id = ${runId} AND tombstoned_at IS NULL`);
    });
  }

  async reserveAdmission(
    input: ReserveAdmissionInput,
  ): Promise<{ readonly fresh: boolean; readonly intent: WorkflowJsonObject }> {
    return this.transaction(async (tx) => {
      const prior = await first(
        tx.rows<{ request_hash: string; intent: string | null }>(
          sql`SELECT request_hash, intent FROM ${tx.tables.admissions} WHERE authority_id = ${input.authorityId} AND launcher_session_id = ${input.launcherSessionId} AND attempt_id = ${input.attemptId}`,
        ),
      );
      if (prior) {
        if (prior.request_hash !== input.requestHash || prior.intent === null) {
          throw new WorkflowStoreError({
            code: 'WORKFLOW_STORE_INVALID_STATE',
            message: 'Workflow attempt ID was reused with a different request.',
            context: { attemptId: input.attemptId },
          });
        }
        return { fresh: false, intent: jsonObject(prior.intent, 'admission intent') };
      }
      await tx.admissions.insert({
        admission_id: this.id(),
        authority_id: input.authorityId,
        launcher_session_id: input.launcherSessionId,
        attempt_id: input.attemptId,
        request_hash: input.requestHash,
        intent: JSON.stringify(input.intent),
        created_at: this.now(),
      });
      return { fresh: true, intent: input.intent };
    });
  }

  async readAdmission(
    authorityId: string,
    launcherSessionId: string,
    attemptId: string,
  ): Promise<WorkflowAdmissionIntentRecord | undefined> {
    const row = await first(
      this.connection.rows<{ request_hash: string; intent: string | null; rejection: string | null }>(
        sql`SELECT request_hash, intent, rejection FROM ${this.connection.tables.admissions} WHERE authority_id = ${authorityId} AND launcher_session_id = ${launcherSessionId} AND attempt_id = ${attemptId}`,
      ),
    );
    if (!row || row.intent === null) return undefined;
    return {
      requestHash: row.request_hash,
      intent: jsonObject(row.intent, 'admission intent'),
      ...(row.rejection === null ? {} : { rejection: JSON.parse(row.rejection) as string[] }),
    };
  }

  async rejectAdmission(
    authorityId: string,
    launcherSessionId: string,
    attemptId: string,
    errors: readonly string[],
  ): Promise<void> {
    await this.connection.admissions
      .update({ rejection: JSON.stringify(errors) })
      .where(
        sql`authority_id = ${authorityId} AND launcher_session_id = ${launcherSessionId} AND attempt_id = ${attemptId} AND run_id IS NULL`,
      );
  }

  async activateOwner(authorityId: string, owner: string): Promise<WorkflowFence> {
    return this.transaction(async (tx) => {
      const row = await first(
        tx.rows<{ fence: number }>(
          sql`SELECT fence FROM ${tx.tables.owners} WHERE authority_id = ${authorityId} AND owner = ${owner}`,
        ),
      );
      const fence: WorkflowFence = { authorityId, owner, token: this.id(), fence: (row?.fence ?? 0) + 1 };
      await tx.write(sql`INSERT INTO ${tx.tables.owners} (authority_id, owner, token, fence, activated_at) VALUES (${authorityId}, ${owner}, ${fence.token}, ${fence.fence}, ${this.now()})
          ON CONFLICT (authority_id, owner) DO UPDATE SET token = excluded.token, fence = excluded.fence, activated_at = excluded.activated_at`);
      return fence;
    });
  }

  async acquireClaim(input: AcquireClaimInput): Promise<WorkflowClaim | undefined> {
    return this.transaction(async (tx) => {
      await this.assertFence(tx, input.fence);
      const timestamp = this.now();
      const held = await first(
        tx.claims
          .select()
          .where(sql`authority_id = ${input.fence.authorityId} AND resource_key = ${input.resourceKey}`),
      );
      if (held && (await this.claimIsLive(tx, held, timestamp))) return undefined;
      const claim: WorkflowClaim = {
        authorityId: input.fence.authorityId,
        resourceKey: input.resourceKey,
        purpose: input.purpose,
        acquisitionId: this.id(),
        owner: input.fence.owner,
        fence: input.fence.fence,
        state: 'claimed',
        expiresAt: timestamp + input.ttlMs,
        ...(input.runId === undefined ? {} : { runId: input.runId }),
        ...(input.expectedRevision === undefined ? {} : { expectedRevision: input.expectedRevision }),
        ...(input.detail === undefined ? {} : { detail: input.detail }),
      };
      await tx.write(sql`INSERT INTO ${tx.tables.claims} (authority_id, resource_key, purpose, acquisition_id, owner, fence, state, expires_at, run_id, expected_revision, detail)
          VALUES (${claim.authorityId}, ${claim.resourceKey}, ${claim.purpose}, ${claim.acquisitionId}, ${claim.owner}, ${claim.fence}, ${claim.state}, ${claim.expiresAt}, ${input.runId ?? null}, ${input.expectedRevision ?? null}, ${input.detail === undefined ? null : JSON.stringify(input.detail)})
          ON CONFLICT (authority_id, resource_key) DO UPDATE SET purpose = excluded.purpose, acquisition_id = excluded.acquisition_id,
            owner = excluded.owner, fence = excluded.fence, state = excluded.state, expires_at = excluded.expires_at,
            run_id = excluded.run_id, expected_revision = excluded.expected_revision, detail = excluded.detail`);
      return claim;
    });
  }

  /**
   * The acquisition ID is the capability: adopting it moves the claim to the adopting activation,
   * so a launcher process can hand a claim to the process that recovers. It adopts exactly once.
   */
  async adoptClaim(ref: WorkflowClaimRef, fence: WorkflowFence): Promise<WorkflowClaim> {
    return this.transaction(async (tx) => {
      await this.assertFence(tx, fence);
      if (ref.authorityId !== fence.authorityId) {
        throw new WorkflowStoreError({
          code: 'WORKFLOW_STORE_STALE_FENCE',
          message: 'This activation does not own the claim.',
          context: {
            resourceKey: ref.resourceKey,
          },
        });
      }
      const changed = await affected(
        tx.claims
          .update({ state: 'adopted', owner: fence.owner, fence: fence.fence })
          .where(
            sql`authority_id = ${ref.authorityId} AND resource_key = ${ref.resourceKey} AND acquisition_id = ${ref.acquisitionId} AND state = 'claimed'`,
          )
          .returning(),
      );
      if (changed === 0) {
        throw new WorkflowStoreError({
          code: 'WORKFLOW_STORE_CLAIM_LOST',
          message: 'The claim is no longer available to adopt.',
          context: {
            resourceKey: ref.resourceKey,
          },
        });
      }
      const row = await first(
        tx.claims.select().where(sql`authority_id = ${ref.authorityId} AND resource_key = ${ref.resourceKey}`),
      );
      return claimFrom(row!);
    });
  }

  async readClaim(authorityId: string, resourceKey: string): Promise<WorkflowClaim | undefined> {
    const row = await first(
      this.connection.claims.select().where(sql`authority_id = ${authorityId} AND resource_key = ${resourceKey}`),
    );
    return row ? claimFrom(row) : undefined;
  }

  async releaseClaim(ref: WorkflowClaimRef): Promise<boolean> {
    const changed = await affected(
      this.connection.claims
        .delete()
        .where(
          sql`authority_id = ${ref.authorityId} AND resource_key = ${ref.resourceKey} AND acquisition_id = ${ref.acquisitionId}`,
        )
        .returning(),
    );
    return changed > 0;
  }

  async admitAttempt(input: AdmitAttemptInput): Promise<AdmitAttemptResult> {
    return this.transaction(async (tx) => {
      const run = await this.requireRunRow(tx, input.runId);
      await this.assertRunFence(tx, run, input.fence);
      if (run.active === 0) {
        throw new WorkflowStoreError({
          code: 'WORKFLOW_STORE_INVALID_STATE',
          message: 'A finished run admits no new attempts.',
          context: {
            runId: input.runId,
          },
        });
      }
      const identityKey = attemptIdentityKey(input);
      const existing = await first(tx.attempts.select().where(sql`identity_key = ${identityKey}`));
      if (existing) {
        if (existing.state === 'settled') return { status: 'replay', attempt: attemptFrom(existing) };
        if (existing.state === 'parked') return { status: 'parked', attempt: attemptFrom(existing) };
        // A second admission of an unsettled attempt means an earlier execution may have had effects.
        await tx.attempts
          .update({ state: 'uncertain', updated_at: this.now() })
          .where(sql`attempt_id = ${existing.attempt_id}`);
        return { status: 'uncertain', attempt: { ...attemptFrom(existing), state: 'uncertain' } };
      }
      const timestamp = this.now();
      const attemptId = this.id();
      await tx.attempts.insert({
        attempt_id: attemptId,
        identity_key: identityKey,
        run_id: input.runId,
        job: input.job,
        matrix_index: input.matrixIndex ?? null,
        step: input.step,
        retry: input.retry,
        child_invocation_id: input.childInvocationId ?? null,
        state: 'running',
        allowed_restart_targets: JSON.stringify(input.allowedRestartTargets ?? []),
        resume_epoch: 0,
        created_at: timestamp,
        updated_at: timestamp,
      });
      return { status: 'admitted', attempt: await this.requireAttempt(tx, attemptId) };
    });
  }

  async bindAttemptSession(attemptId: string, sessionId: string, fence: WorkflowFence): Promise<WorkflowAttempt> {
    return this.mutateAttempt(attemptId, fence, ['running'], (tx) =>
      tx.attempts.update({ session_id: sessionId, updated_at: this.now() }).where(sql`attempt_id = ${attemptId}`),
    );
  }

  async readAttempt(attemptId: string): Promise<WorkflowAttempt | undefined> {
    const row = await first(this.connection.attempts.select().where(sql`attempt_id = ${attemptId}`));
    return row ? attemptFrom(row) : undefined;
  }

  async recordOutcome(attemptId: string, outcome: WorkflowOutcome, sessionId?: string): Promise<RecordOutcomeResult> {
    return this.transaction(async (tx) => {
      const row = await this.requireAttemptRow(tx, attemptId);
      if (row.state !== 'running') return { status: 'refused', reason: 'not-running' };
      // Only the session the engine bound to this attempt may decide it.
      if (sessionId !== undefined && row.session_id !== sessionId)
        return { status: 'refused', reason: 'foreign-session' };
      if (
        outcome.kind === 'fix' &&
        !(JSON.parse(row.allowed_restart_targets) as string[]).includes(outcome.restartFrom)
      ) {
        return { status: 'refused', reason: 'restart-target' };
      }
      const next = outcomeJson(outcome);
      if (row.outcome !== null) {
        if (row.outcome === next) return { status: 'unchanged', attempt: attemptFrom(row) };
        // A complete is only intent until settlement, so a later fail still wins; nothing else replaces an outcome.
        const current = outcomeFrom(row.outcome);
        if (!(current?.kind === 'complete' && outcome.kind === 'fail'))
          return { status: 'conflict', attempt: attemptFrom(row) };
      }
      if (outcome.kind === 'fail' && row.child_invocation_id === null && !(await this.failLead(tx, row)))
        return { status: 'refused', reason: 'not-running' };
      await tx.attempts.update({ outcome: next, updated_at: this.now() }).where(sql`attempt_id = ${attemptId}`);
      return { status: 'recorded', attempt: await this.requireAttempt(tx, attemptId) };
    });
  }

  async settleAttempt(attemptId: string, result: WorkflowJsonObject, fence: WorkflowFence): Promise<WorkflowAttempt> {
    return this.transaction(async (tx) => {
      const row = await this.requireAttemptRow(tx, attemptId);
      await this.assertRunFence(tx, await this.requireRunRow(tx, row.run_id), fence);
      // The first settlement wins; a repeat is a retry of the same write.
      if (row.state === 'settled') return attemptFrom(row);
      if (row.state === 'parked') {
        throw new WorkflowStoreError({
          code: 'WORKFLOW_STORE_INVALID_STATE',
          message: 'A parked attempt settles only after it resumes.',
          context: {
            attemptId,
          },
        });
      }
      await tx.attempts
        .update({ state: 'settled', result: JSON.stringify(result), updated_at: this.now() })
        .where(sql`attempt_id = ${attemptId}`);
      return this.requireAttempt(tx, attemptId);
    });
  }

  async parkAttempt(attemptId: string, wait: WorkflowJsonObject, fence: WorkflowFence): Promise<WorkflowAttempt> {
    return this.mutateAttempt(attemptId, fence, ['running'], (tx) =>
      tx.attempts
        .update({ state: 'parked', wait: JSON.stringify(wait), updated_at: this.now() })
        .where(sql`attempt_id = ${attemptId}`),
    );
  }

  async admitResume(attemptId: string, epoch: number, fence: WorkflowFence): Promise<WorkflowAttempt | undefined> {
    return this.transaction(async (tx) => {
      const row = await this.requireAttemptRow(tx, attemptId);
      await this.assertRunFence(tx, await this.requireRunRow(tx, row.run_id), fence);
      const changed = await affected(
        tx.attempts
          .update({ state: 'running', resume_epoch: sql`resume_epoch + 1`, updated_at: this.now() })
          .where(sql`attempt_id = ${attemptId} AND state = 'parked' AND resume_epoch = ${epoch}`)
          .returning(),
      );
      return changed === 0 ? undefined : this.requireAttempt(tx, attemptId);
    });
  }

  async recordNudge(attemptId: string, cap: number): Promise<boolean> {
    const changed = await affected(
      this.connection.attempts
        .update({ nudges: sql`nudges + 1`, updated_at: this.now() })
        .where(sql`attempt_id = ${attemptId} AND state = 'running' AND nudges < ${cap}`)
        .returning(),
    );
    return changed > 0;
  }

  async appendEvent(runId: string, event: WorkflowEventInput): Promise<WorkflowEvent> {
    return this.transaction(async (tx) => {
      await this.requireRunRow(tx, runId);
      return this.append(tx, runId, event);
    });
  }

  async eventsAfter(runId: string, after: number, limit = DEFAULT_EVENT_PAGE): Promise<WorkflowEvent[]> {
    const rows = await this.connection.events
      .ordered(sql`run_id = ${runId} AND sequence > ${after}`, sql`sequence`)
      .limit(limit);
    return rows.map(eventFrom);
  }

  async readLead(runId: string, lead: string): Promise<WorkflowLeadRecord | undefined> {
    const run = await first(
      this.connection.rows<{ lineage_id: string }>(
        sql`SELECT lineage_id FROM ${this.connection.tables.runs} WHERE run_id = ${runId}`,
      ),
    );
    if (!run) return undefined;
    const row = await first(
      this.connection.leads.select().where(sql`lineage_id = ${run.lineage_id} AND lead_key = ${lead}`),
    );
    return row ? this.leadFrom(this.connection, row) : undefined;
  }

  async listLeads(runId: string): Promise<WorkflowLeadRecord[]> {
    const rows = await this.connection.rows<LeadRow>(
      sql`SELECT l.* FROM ${this.connection.tables.leads} l JOIN ${this.connection.tables.runs} r ON r.lineage_id = l.lineage_id WHERE r.run_id = ${runId} ORDER BY l.lead_key`,
    );
    return Promise.all(rows.map((row) => this.leadFrom(this.connection, row)));
  }

  async writeLead(input: WriteLeadInput): Promise<WorkflowLeadRecord> {
    return this.transaction(async (tx) => {
      const run = await this.requireRunRow(tx, input.runId);
      const row = await first(
        tx.leads.select().where(sql`lineage_id = ${run.lineage_id} AND lead_key = ${input.lead}`),
      );
      if ((row?.revision ?? 0) !== input.expectedRevision) {
        throw new WorkflowStoreError({
          code: 'WORKFLOW_STORE_REVISION_CONFLICT',
          message: 'Managed lead changed since it was read.',
          context: {
            runId: input.runId,
            lead: input.lead,
            expectedRevision: input.expectedRevision,
            revision: row?.revision ?? 0,
          },
        });
      }
      let accepted = row?.accepted_attempt_id ?? null;
      if (input.acceptAttemptId !== undefined) {
        const attempt = await this.requireAttemptRow(tx, input.acceptAttemptId);
        if (attempt.run_id !== input.runId || outcomeFrom(attempt.outcome)?.kind === 'fail') {
          throw new WorkflowStoreError({
            code: 'WORKFLOW_STORE_INVALID_STATE',
            message: 'A failed step cannot be accepted.',
            context: {
              attemptId: input.acceptAttemptId,
            },
          });
        }
        accepted = input.acceptAttemptId;
      }
      await tx.write(sql`INSERT INTO ${tx.tables.leads} (lineage_id, lead_key, run_id, revision, state, accepted_attempt_id, updated_at) VALUES (${run.lineage_id}, ${input.lead}, ${input.runId}, ${input.expectedRevision + 1}, ${JSON.stringify(input.state)}, ${accepted}, ${this.now()})
          ON CONFLICT (lineage_id, lead_key) DO UPDATE SET run_id = excluded.run_id, revision = excluded.revision, state = excluded.state,
            accepted_attempt_id = excluded.accepted_attempt_id, updated_at = excluded.updated_at`);
      for (const invocation of input.invocations) {
        await tx.write(sql`INSERT INTO ${tx.tables.invocations} (invocation_id, lineage_id, lead_key, job, state, record, sequence)
            VALUES (${invocation.invocationId}, ${run.lineage_id}, ${input.lead}, ${invocation.job}, ${invocation.state}, ${JSON.stringify(invocation)}, (SELECT COALESCE(MAX(sequence), 0) + 1 FROM ${tx.tables.invocations} WHERE lineage_id = ${run.lineage_id} AND lead_key = ${input.lead}))
            ON CONFLICT (invocation_id) DO UPDATE SET state = excluded.state, record = excluded.record
            WHERE ${tx.tables.invocations}.lineage_id = excluded.lineage_id AND ${tx.tables.invocations}.lead_key = excluded.lead_key`);
      }
      const written = await first(
        tx.leads.select().where(sql`lineage_id = ${run.lineage_id} AND lead_key = ${input.lead}`),
      );
      return this.leadFrom(tx, written!);
    });
  }

  async listArtifactHeads(runId: string): Promise<WorkflowArtifactVersion[]> {
    const rows = await this.connection
      .rows<ArtifactVersionRow>(sql`SELECT v.* FROM ${this.connection.tables.artifacts} a
        JOIN ${this.connection.tables.runs} r ON r.lineage_id = a.lineage_id
        JOIN ${this.connection.tables.artifact_versions} v ON v.version_id = a.head_version_id
        WHERE r.run_id = ${runId} ORDER BY a.path`);
    return rows.map(artifactVersionFrom);
  }

  async listArtifactVersions(runId: string, path?: string): Promise<WorkflowArtifactVersion[]> {
    const ordered = async () => {
      const rows = await this.connection
        .rows<ArtifactVersionRow>(sql`SELECT v.* FROM ${this.connection.tables.artifact_versions} v JOIN ${this.connection.tables.runs} r ON r.lineage_id = v.lineage_id
        WHERE r.run_id = ${runId}${path === undefined ? undefined : sql` AND v.path = ${path}`} ORDER BY v.rowid`);
      return rows.map(artifactVersionFrom);
    };
    if (path === undefined) return ordered();
    return this.connection.variant({
      postgres: ordered,
      sqlite: async () => {
        // Preserve insertion order without workerd reading a temporary sort table for every match.
        const rows = await this.connection.rows<
          ArtifactVersionRow & { insertion_id: string }
        >(sql`SELECT v.*, CAST(v.rowid AS TEXT) AS insertion_id FROM ${this.connection.tables.artifact_versions} v
          JOIN ${this.connection.tables.runs} r ON r.lineage_id = v.lineage_id WHERE r.run_id = ${runId} AND v.path = ${path}`);
        rows.sort((a, b) => Number(BigInt(a.insertion_id) - BigInt(b.insertion_id)));
        return rows.map(artifactVersionFrom);
      },
    });
  }

  async readArtifactVersion(versionId: string): Promise<WorkflowArtifactVersion | undefined> {
    const row = await first(this.connection.artifact_versions.select().where(sql`version_id = ${versionId}`));
    return row ? artifactVersionFrom(row) : undefined;
  }

  async commitArtifactVersion(input: CommitArtifactVersionInput): Promise<WorkflowArtifactVersion> {
    return this.transaction(async (tx) => {
      const run = await this.requireRunRow(tx, input.runId);
      const head = await first(
        tx.rows<{ head_seq: number }>(
          sql`SELECT head_seq FROM ${tx.tables.artifacts} WHERE lineage_id = ${run.lineage_id} AND path = ${input.path}`,
        ),
      );
      if ((head?.head_seq ?? 0) !== input.expectedSeq) {
        throw new WorkflowStoreError({
          code: 'WORKFLOW_STORE_REVISION_CONFLICT',
          message: 'Artifact head changed since it was read.',
          context: {
            runId: input.runId,
            path: input.path,
            expectedSeq: input.expectedSeq,
            seq: head?.head_seq ?? 0,
          },
        });
      }
      const versionId = this.id();
      const seq = input.expectedSeq + 1;
      const timestamp = this.now();
      await tx.write(sql`INSERT INTO ${tx.tables.artifact_versions}
          (version_id, lineage_id, run_id, path, seq, sha, size, mtime_ms, object_key, writer, created_at, swept_at)
          VALUES (${versionId}, ${run.lineage_id}, ${input.runId}, ${input.path}, ${seq}, ${input.sha}, ${input.size}, ${input.mtimeMs ?? null}, ${input.objectKey ?? null}, ${JSON.stringify(input.writer)}, ${timestamp}, NULL)`);
      await tx.write(sql`INSERT INTO ${tx.tables.artifacts} (lineage_id, path, head_version_id, head_seq, updated_at) VALUES (${run.lineage_id}, ${input.path}, ${versionId}, ${seq}, ${timestamp})
          ON CONFLICT (lineage_id, path) DO UPDATE SET head_version_id = excluded.head_version_id,
            head_seq = excluded.head_seq, updated_at = excluded.updated_at`);
      const row = await first(tx.artifact_versions.select().where(sql`version_id = ${versionId}`));
      return artifactVersionFrom(row!);
    });
  }

  async pinArtifactVersions(references: readonly WorkflowArtifactReference[]): Promise<void> {
    if (references.length === 0) return;
    await this.transaction(async (tx) => {
      const timestamp = this.now();
      for (const reference of references) {
        await tx.write(
          sql`INSERT INTO ${tx.tables.artifact_refs} (version_id, kind, owner, created_at) VALUES (${reference.versionId}, ${reference.kind}, ${reference.owner}, ${timestamp}) ON CONFLICT (version_id, kind, owner) DO NOTHING`,
        );
      }
    });
  }

  async unreferencedArtifactVersions(runId: string): Promise<WorkflowArtifactVersion[]> {
    const rows = await this.connection
      .rows<ArtifactVersionRow>(sql`SELECT v.* FROM ${this.connection.tables.artifact_versions} v JOIN ${this.connection.tables.runs} r ON r.lineage_id = v.lineage_id
        WHERE r.run_id = ${runId} AND v.swept_at IS NULL AND v.object_key IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM ${this.connection.tables.artifacts} a WHERE a.head_version_id = v.version_id)
          AND NOT EXISTS (SELECT 1 FROM ${this.connection.tables.artifact_refs} f WHERE f.version_id = v.version_id)
          AND NOT EXISTS (
            SELECT 1 FROM ${this.connection.tables.artifact_versions} k
            WHERE k.lineage_id = v.lineage_id AND k.object_key = v.object_key AND k.version_id <> v.version_id
              AND (EXISTS (SELECT 1 FROM ${this.connection.tables.artifacts} a WHERE a.head_version_id = k.version_id)
                OR EXISTS (SELECT 1 FROM ${this.connection.tables.artifact_refs} f WHERE f.version_id = k.version_id)))
        ORDER BY v.path, v.seq`);
    return rows.map(artifactVersionFrom);
  }

  async markArtifactVersionsSwept(versionIds: readonly string[]): Promise<void> {
    if (versionIds.length === 0) return;
    await this.transaction(async (tx) => {
      const timestamp = this.now();
      for (const versionId of versionIds) {
        await tx.artifact_versions
          .update({ swept_at: timestamp })
          .where(sql`version_id = ${versionId} AND swept_at IS NULL`);
      }
    });
  }

  async writeAssignment(input: WriteAssignmentInput): Promise<WorkflowAssignmentRecord> {
    return this.transaction(async (tx) => {
      const run = await this.requireRunRow(tx, input.runId);
      const descriptor = canonicalJson(input.descriptor);
      const existing = await first(
        tx.assignments.select().where(sql`lineage_id = ${run.lineage_id} AND assignment_id = ${input.assignmentId}`),
      );
      if (existing) {
        if (existing.descriptor_hash !== descriptor || existing.job !== input.job)
          throw new WorkflowStoreError({
            code: 'WORKFLOW_STORE_INVALID_STATE',
            message: 'This assignment ID was already used with different inputs.',
            context: { assignmentId: input.assignmentId },
          });
        return assignmentFrom(existing);
      }
      await tx.write(sql`INSERT INTO ${tx.tables.assignments} (lineage_id, assignment_id, invocation_id, job, descriptor, descriptor_hash, created_at)
          VALUES (${run.lineage_id}, ${input.assignmentId}, ${input.invocationId}, ${input.job}, ${JSON.stringify(input.descriptor)}, ${descriptor}, ${this.now()})`);
      const row = await first(
        tx.assignments.select().where(sql`lineage_id = ${run.lineage_id} AND assignment_id = ${input.assignmentId}`),
      );
      return assignmentFrom(row!);
    });
  }

  async readAssignment(runId: string, assignmentId: string): Promise<WorkflowAssignmentRecord | undefined> {
    const row = await first(
      this.connection
        .rows<AssignmentRow>(sql`SELECT a.* FROM ${this.connection.tables.assignments} a JOIN ${this.connection.tables.runs} r ON r.lineage_id = a.lineage_id
        WHERE r.run_id = ${runId} AND a.assignment_id = ${assignmentId}`),
    );
    return row ? assignmentFrom(row) : undefined;
  }

  async createDynamicRun(input: CreateDynamicRunInput): Promise<WorkflowDynamicRun> {
    const timestamp = this.now();
    await this.connection
      .write(sql`INSERT INTO ${this.connection.tables.dynamic_runs} (record_id, authority_id, owner_session_id, source, source_hash, status, state, revision, created_at, updated_at)
        VALUES (${input.recordId}, ${input.authorityId}, ${input.ownerSessionId}, ${input.source}, ${input.sourceHash}, 'running', ${JSON.stringify(input.state)}, ${input.revision}, ${timestamp}, ${timestamp})`);
    return (await this.readDynamicRun(input.recordId))!;
  }

  async readDynamicRun(recordId: string): Promise<WorkflowDynamicRun | undefined> {
    const row = await first(this.connection.dynamic_runs.select().where(sql`record_id = ${recordId}`));
    return row ? dynamicRunFrom(row) : undefined;
  }

  async maxDynamicRunRevision(authorityId: string, ownerSessionId?: string): Promise<number> {
    const row =
      ownerSessionId === undefined
        ? await first(
            this.connection.rows<{ revision: number | null }>(
              sql`SELECT MAX(revision) AS revision FROM ${this.connection.tables.dynamic_runs} WHERE authority_id = ${authorityId}`,
            ),
          )
        : await first(
            this.connection.rows<{ revision: number | null }>(
              sql`SELECT MAX(revision) AS revision FROM ${this.connection.tables.dynamic_runs} WHERE authority_id = ${authorityId} AND owner_session_id = ${ownerSessionId}`,
            ),
          );
    return Number(row?.revision ?? 0);
  }

  async listDynamicRuns(
    authorityId: string,
    ownerSessionId?: string,
    statuses?: readonly WorkflowDynamicStatus[],
  ): Promise<WorkflowDynamicRun[]> {
    if (statuses && statuses.length === 0) return [];
    const { dynamic_runs: t } = this.connection.tables;
    const rows = await this.connection.dynamic_runs.ordered(
      and(
        eq(t.authority_id, authorityId),
        ownerSessionId === undefined ? undefined : eq(t.owner_session_id, ownerSessionId),
        statuses ? inArray(t.status, [...statuses]) : undefined,
      ),
      sql`created_at,record_id`,
    );
    return rows.map(dynamicRunFrom);
  }

  async updateDynamicRun(input: UpdateDynamicRunInput): Promise<void> {
    // The source columns are deliberately absent: a record's source never changes.
    await this.connection.dynamic_runs
      .update({
        status: input.status,
        state: JSON.stringify(input.state),
        revision: input.revision,
        updated_at: this.now(),
      })
      .where(sql`record_id = ${input.recordId} AND revision <= ${input.revision}`);
  }

  async beginDynamicStep(
    input: WorkflowDynamicStepKey & { readonly promptHash?: string },
  ): Promise<WorkflowDynamicStep> {
    return this.transaction(async (tx) => {
      const existing = await first(
        tx.dynamic_steps
          .select()
          .where(
            sql`record_id = ${input.recordId} AND ordinal = ${input.ordinal} AND path = ${input.path} AND call_kind = ${input.kind} AND call_index = ${input.callIndex}`,
          ),
      );
      if (existing) return dynamicStepFrom(existing);
      const timestamp = this.now();
      await tx.write(sql`INSERT INTO ${tx.tables.dynamic_steps} (record_id, ordinal, path, call_kind, call_index, prompt_hash, result, state, created_at, updated_at)
          VALUES (${input.recordId}, ${input.ordinal}, ${input.path}, ${input.kind}, ${input.callIndex}, ${input.promptHash ?? null}, NULL, 'started', ${timestamp}, ${timestamp})`);
      return { ...input, state: 'started' };
    });
  }

  async settleDynamicStep(input: WorkflowDynamicStepKey & { readonly result: unknown }): Promise<void> {
    await this.connection.dynamic_steps
      .update({ result: JSON.stringify(input.result), state: 'completed', updated_at: this.now() })
      .where(
        sql`record_id = ${input.recordId} AND ordinal = ${input.ordinal} AND path = ${input.path} AND call_kind = ${input.kind} AND call_index = ${input.callIndex} AND state = 'started'`,
      );
  }

  async discardDynamicStep(input: WorkflowDynamicStepKey): Promise<void> {
    await this.connection.dynamic_steps
      .delete()
      .where(
        sql`record_id = ${input.recordId} AND ordinal = ${input.ordinal} AND path = ${input.path} AND call_kind = ${input.kind} AND call_index = ${input.callIndex}`,
      );
  }

  async listDynamicSteps(recordId: string): Promise<WorkflowDynamicStep[]> {
    const rows = await this.connection.dynamic_steps.ordered(
      sql`record_id = ${recordId}`,
      sql`ordinal, call_kind, path, call_index`,
    );
    return rows.map(dynamicStepFrom);
  }

  /**
   * A lead's fail, in its outcome's transaction: the revision bump refuses any write the lead
   * prepared before it, and its running children are recorded interrupted so a late settlement
   * cannot overwrite the failure. False when the attempt's acceptance already committed.
   */
  private async failLead(tx: Executor, attempt: AttemptRow): Promise<boolean> {
    const run = await this.requireRunRow(tx, attempt.run_id);
    const lead = await first(
      tx.leads
        .select()
        .where(sql`lineage_id = ${run.lineage_id} AND lead_key = ${attempt.job} AND run_id = ${attempt.run_id}`),
    );
    if (!lead) return true;
    if (lead.accepted_attempt_id === attempt.attempt_id) return false;
    const timestamp = this.now();
    await tx.leads
      .update({
        revision: sql`revision + 1`,
        state: JSON.stringify({ ...jsonObject(lead.state, 'state'), accepted: false }),
        updated_at: timestamp,
      })
      .where(sql`lineage_id = ${lead.lineage_id} AND lead_key = ${lead.lead_key}`);
    const running = await tx.rows<{ invocation_id: string; record: string }>(
      sql`SELECT invocation_id, record FROM ${tx.tables.invocations} WHERE lineage_id = ${lead.lineage_id} AND lead_key = ${lead.lead_key} AND state = 'running'`,
    );
    for (const invocation of running) {
      await tx.invocations
        .update({
          state: 'interrupted',
          record: JSON.stringify({
            ...jsonObject(invocation.record, 'record'),
            state: 'interrupted',
            endedAt: new Date(timestamp).toISOString(),
          }),
        })
        .where(sql`invocation_id = ${invocation.invocation_id}`);
    }
    return true;
  }

  private async leadFrom(executor: Executor, row: LeadRow): Promise<WorkflowLeadRecord> {
    const invocations = await executor.rows<{ record: string }>(
      sql`SELECT record FROM ${executor.tables.invocations} WHERE lineage_id = ${row.lineage_id} AND lead_key = ${row.lead_key} ORDER BY sequence`,
    );
    return {
      runId: row.run_id,
      lead: row.lead_key,
      revision: row.revision,
      state: jsonObject(row.state, 'lead state'),
      invocations: invocations.map((item) => jsonObject(item.record, 'invocation') as WorkflowInvocationRecord),
      ...(row.accepted_attempt_id === null ? {} : { acceptedAttemptId: row.accepted_attempt_id }),
    };
  }

  private async append(tx: Executor, runId: string, event: WorkflowEventInput): Promise<WorkflowEvent> {
    if (event.operationKey !== undefined) {
      const existing = await first(
        tx.events.select().where(sql`run_id = ${runId} AND operation_key = ${event.operationKey}`),
      );
      if (existing) return eventFrom(existing);
    }
    const next = await first(
      tx.rows<{ sequence: number }>(
        sql`SELECT COALESCE(MAX(sequence), 0) + 1 AS sequence FROM ${tx.tables.events} WHERE run_id = ${runId}`,
      ),
    );
    const row: EventRow = {
      run_id: runId,
      sequence: next?.sequence ?? 1,
      kind: event.kind,
      payload: JSON.stringify(event.payload ?? {}),
      operation_key: event.operationKey ?? null,
      actor: event.actor ?? null,
      created_at: this.now(),
    };
    await tx.events.insert({
      run_id: row.run_id,
      sequence: row.sequence,
      kind: row.kind,
      payload: row.payload,
      operation_key: row.operation_key,
      actor: row.actor,
      created_at: row.created_at,
    });
    return eventFrom(row);
  }

  private async mutateAttempt(
    attemptId: string,
    fence: WorkflowFence,
    allowed: readonly WorkflowAttemptState[],
    write: (tx: Executor) => PromiseLike<unknown>,
  ): Promise<WorkflowAttempt> {
    return this.transaction(async (tx) => {
      const row = await this.requireAttemptRow(tx, attemptId);
      await this.assertRunFence(tx, await this.requireRunRow(tx, row.run_id), fence);
      if (!allowed.includes(row.state as WorkflowAttemptState)) {
        throw new WorkflowStoreError({
          code: 'WORKFLOW_STORE_INVALID_STATE',
          message: `Attempt is ${row.state}.`,
          context: {
            attemptId,
            allowed,
          },
        });
      }
      await write(tx);
      return this.requireAttempt(tx, attemptId);
    });
  }

  private async fenceIsCurrent(executor: Executor, fence: WorkflowFence): Promise<boolean> {
    const row = await first(
      executor.rows<{ token: string; fence: number }>(
        sql`SELECT token, fence FROM ${executor.tables.owners} WHERE authority_id = ${fence.authorityId} AND owner = ${fence.owner}`,
      ),
    );
    return row?.token === fence.token && row.fence === fence.fence;
  }

  private async assertFence(tx: Executor, fence: WorkflowFence): Promise<void> {
    if (!(await this.fenceIsCurrent(tx, fence))) {
      this.forgetActivation(fence);
      throw new WorkflowStoreError({
        code: 'WORKFLOW_STORE_STALE_FENCE',
        message: 'This workflow activation has been replaced.',
        context: {
          authorityId: fence.authorityId,
          owner: fence.owner,
          fence: fence.fence,
        },
      });
    }
  }

  /** The fence must be current and belong to the run's own authority. */
  private async assertRunFence(tx: Executor, run: RunRow, fence: WorkflowFence): Promise<void> {
    if (run.authority_id !== fence.authorityId) {
      throw new WorkflowStoreError({
        code: 'WORKFLOW_STORE_STALE_FENCE',
        message: 'This activation does not own the run.',
        context: {
          runId: run.run_id,
        },
      });
    }
    await this.assertFence(tx, fence);
  }

  /** Unexpired claims are live; an expired adopted claim stays live while its adopting activation is current. */
  private async claimIsLive(tx: Executor, claim: ClaimRow, timestamp: number): Promise<boolean> {
    if (claim.expires_at > timestamp) return true;
    if (claim.state !== 'adopted') return false;
    const owner = await first(
      tx.rows<{ fence: number }>(
        sql`SELECT fence FROM ${tx.tables.owners} WHERE authority_id = ${claim.authority_id} AND owner = ${claim.owner}`,
      ),
    );
    return owner?.fence === claim.fence;
  }

  private async requireRunRow(tx: Executor, runId: string): Promise<RunRow> {
    const row = await first(tx.runs.select().where(sql`run_id = ${runId}`));
    if (!row)
      throw new WorkflowStoreError({
        code: 'WORKFLOW_STORE_NOT_FOUND',
        message: 'Workflow run not found.',
        context: { runId },
      });
    return row;
  }

  private async requireRun(tx: Executor, runId: string): Promise<WorkflowRun> {
    return runFrom(await this.requireRunRow(tx, runId));
  }

  private async requireAttemptRow(tx: Executor, attemptId: string): Promise<AttemptRow> {
    const row = await first(tx.attempts.select().where(sql`attempt_id = ${attemptId}`));
    if (!row)
      throw new WorkflowStoreError({
        code: 'WORKFLOW_STORE_NOT_FOUND',
        message: 'Workflow attempt not found.',
        context: { attemptId },
      });
    return row;
  }

  private async requireAttempt(tx: Executor, attemptId: string): Promise<WorkflowAttempt> {
    return attemptFrom(await this.requireAttemptRow(tx, attemptId));
  }
}

export type WorkflowStoreEffectError = WorkflowStoreError | WorkflowExecutionError;

/** Effect facade over `WorkflowStorePort`, surfacing `WorkflowStoreError` verbatim. */
export type WorkflowStoreEffect = {
  [K in keyof WorkflowStorePort]: WorkflowStorePort[K] extends (...args: infer Args) => Promise<infer Result>
    ? (...args: Args) => Effect.Effect<Result, WorkflowStoreEffectError>
    : WorkflowStorePort[K];
};

function toStoreEffectError(operation: string, cause: unknown): WorkflowStoreEffectError {
  if (cause instanceof WorkflowStoreError) return cause;
  const message = cause instanceof Error ? cause.message : String(cause);
  return new WorkflowExecutionError({
    message,
    code: 'WORKFLOW_STORE_IO_ERROR',
    context: { operation },
    cause,
  });
}

export function makeWorkflowStoreEffect(store: WorkflowStorePort): WorkflowStoreEffect {
  const wrap = <A>(operation: string, run: () => Promise<A>): Effect.Effect<A, WorkflowStoreEffectError> =>
    Effect.tryPromise({
      try: run,
      catch: (cause) => toStoreEffectError(operation, cause),
    });

  return {
    admitRun: (input) => wrap('admitRun', () => store.admitRun(input)),
    readRun: (runId) => wrap('readRun', () => store.readRun(runId)),
    readRunsById: (authorityId, ids) => wrap('readRunsById', () => store.readRunsById(authorityId, ids)),
    readRunRevision: (runId) => wrap('readRunRevision', () => store.readRunRevision(runId)),
    listRuns: (input) => wrap('listRuns', () => store.listRuns(input)),
    latestRun: (input) => wrap('latestRun', () => store.latestRun(input)),
    listLineage: (lineageId) => wrap('listLineage', () => store.listLineage(lineageId)),
    listLineageRunIds: (runId) => wrap('listLineageRunIds', () => store.listLineageRunIds(runId)),
    listWorkspaces: (authorityId) => wrap('listWorkspaces', () => store.listWorkspaces(authorityId)),
    listAuthorities: () => wrap('listAuthorities', () => store.listAuthorities()),
    updateRun: (input) => wrap('updateRun', () => store.updateRun(input)),
    tombstoneRun: (runId) => wrap('tombstoneRun', () => store.tombstoneRun(runId)),
    reserveAdmission: (input) => wrap('reserveAdmission', () => store.reserveAdmission(input)),
    readAdmission: (authorityId, launcherSessionId, attemptId) =>
      wrap('readAdmission', () => store.readAdmission(authorityId, launcherSessionId, attemptId)),
    rejectAdmission: (authorityId, launcherSessionId, attemptId, errors) =>
      wrap('rejectAdmission', () => store.rejectAdmission(authorityId, launcherSessionId, attemptId, errors)),
    activateOwner: (authorityId, owner) => wrap('activateOwner', () => store.activateOwner(authorityId, owner)),
    currentActivation: (authorityId, owner) =>
      wrap('currentActivation', () => store.currentActivation(authorityId, owner)),
    acquireClaim: (input) => wrap('acquireClaim', () => store.acquireClaim(input)),
    adoptClaim: (ref, fence) => wrap('adoptClaim', () => store.adoptClaim(ref, fence)),
    readClaim: (authorityId, resourceKey) => wrap('readClaim', () => store.readClaim(authorityId, resourceKey)),
    releaseClaim: (ref) => wrap('releaseClaim', () => store.releaseClaim(ref)),
    admitAttempt: (input) => wrap('admitAttempt', () => store.admitAttempt(input)),
    bindAttemptSession: (attemptId, sessionId, fence) =>
      wrap('bindAttemptSession', () => store.bindAttemptSession(attemptId, sessionId, fence)),
    readAttempt: (attemptId) => wrap('readAttempt', () => store.readAttempt(attemptId)),
    recordOutcome: (attemptId, outcome, sessionId) =>
      wrap('recordOutcome', () => store.recordOutcome(attemptId, outcome, sessionId)),
    recordNudge: (attemptId, cap) => wrap('recordNudge', () => store.recordNudge(attemptId, cap)),
    settleAttempt: (attemptId, result, fence) =>
      wrap('settleAttempt', () => store.settleAttempt(attemptId, result, fence)),
    parkAttempt: (attemptId, wait, fence) => wrap('parkAttempt', () => store.parkAttempt(attemptId, wait, fence)),
    admitResume: (attemptId, epoch, fence) => wrap('admitResume', () => store.admitResume(attemptId, epoch, fence)),
    appendEvent: (runId, event) => wrap('appendEvent', () => store.appendEvent(runId, event)),
    eventsAfter: (runId, after, limit) => wrap('eventsAfter', () => store.eventsAfter(runId, after, limit)),
    readLead: (runId, lead) => wrap('readLead', () => store.readLead(runId, lead)),
    listLeads: (runId) => wrap('listLeads', () => store.listLeads(runId)),
    writeLead: (input) => wrap('writeLead', () => store.writeLead(input)),
    listArtifactHeads: (runId) => wrap('listArtifactHeads', () => store.listArtifactHeads(runId)),
    listArtifactVersions: (runId, path) => wrap('listArtifactVersions', () => store.listArtifactVersions(runId, path)),
    readArtifactVersion: (versionId) => wrap('readArtifactVersion', () => store.readArtifactVersion(versionId)),
    commitArtifactVersion: (input) => wrap('commitArtifactVersion', () => store.commitArtifactVersion(input)),
    pinArtifactVersions: (references) => wrap('pinArtifactVersions', () => store.pinArtifactVersions(references)),
    unreferencedArtifactVersions: (runId) =>
      wrap('unreferencedArtifactVersions', () => store.unreferencedArtifactVersions(runId)),
    markArtifactVersionsSwept: (versionIds) =>
      wrap('markArtifactVersionsSwept', () => store.markArtifactVersionsSwept(versionIds)),
    writeAssignment: (input) => wrap('writeAssignment', () => store.writeAssignment(input)),
    readAssignment: (runId, assignmentId) => wrap('readAssignment', () => store.readAssignment(runId, assignmentId)),
    createDynamicRun: (input) => wrap('createDynamicRun', () => store.createDynamicRun(input)),
    readDynamicRun: (recordId) => wrap('readDynamicRun', () => store.readDynamicRun(recordId)),
    maxDynamicRunRevision: (authorityId, ownerSessionId) =>
      wrap('maxDynamicRunRevision', () => store.maxDynamicRunRevision(authorityId, ownerSessionId)),
    listDynamicRuns: (authorityId, ownerSessionId, statuses) =>
      wrap('listDynamicRuns', () => store.listDynamicRuns(authorityId, ownerSessionId, statuses)),
    updateDynamicRun: (input) => wrap('updateDynamicRun', () => store.updateDynamicRun(input)),
    beginDynamicStep: (input) => wrap('beginDynamicStep', () => store.beginDynamicStep(input)),
    settleDynamicStep: (input) => wrap('settleDynamicStep', () => store.settleDynamicStep(input)),
    discardDynamicStep: (input) => wrap('discardDynamicStep', () => store.discardDynamicStep(input)),
    listDynamicSteps: (recordId) => wrap('listDynamicSteps', () => store.listDynamicSteps(recordId)),
  };
}

export function WorkflowStoreLayer(options: WorkflowStoreOptions): Layer.Layer<WorkflowStore> {
  return Layer.effect(
    WorkflowStore,
    Effect.sync(() => PoDbWorkflowStoreService.attach(options)),
  );
}
