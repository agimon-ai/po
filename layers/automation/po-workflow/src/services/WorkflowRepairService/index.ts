import { getOrThrow, pathExists } from '@agimon-ai/po-core/platform';
import { Schema as S } from 'effect';
import { Effect, Layer } from 'effect';

import { errnoCode } from '../../dataTypes/workflowPlatform';
import { WorkflowRecoveryError } from '../../dataTypes/WorkflowRecoveryError';
import { WorkflowRepairRecordSchema } from '../../schemas/workflowEngine';
/**
 * WorkflowRepairService
 *
 * DESIGN PATTERNS:
 * - Service pattern for business logic encapsulation
 * - Single responsibility principle
 *
 * CODING STANDARDS:
 * - Use async/await for asynchronous operations
 * - Throw descriptive errors for error cases
 * - Keep methods focused and well-named
 * - Document complex logic with comments
 *
 * AVOID:
 * - Mixing concerns (keep focused on single domain)
 * - Direct tool implementation (services should be tool-agnostic)
 */
import type {
  WorkflowRepairJobStatus,
  WorkflowRepairRecord,
  WorkflowRepairRoutingFallback,
} from '../../schemas/workflowEngine';
import { basename, resolve } from '../workflowHost/path';
import { WorkflowRepair, WorkflowRuntimeEnv } from '../workflowLayers';
import type { WorkflowRuntimeContext } from '../workflowRuntime/type';

const ISSUES_DIRNAME = 'issues';
const ISSUE_FILENAME = 'issue.md';
const REPAIR_FILENAME = 'repair.json';
const MINIMUM_REPAIR_ID_WIDTH = 3;
const DEVELOPMENT_JOB_NAME = 'development';
const FALLBACK_RESTART_JOB_INDEX = 1;

export interface CreateWorkflowRepairInput {
  emittingJob: string;
  fixContent: string;
  fixCycle: number;
  invalidTarget?: string;
  jobOrder: string[];
  restartFrom?: string;
  runDir: string;
}

export interface ResolveRepairRouteResult {
  rejected: boolean;
  restartFrom: string;
  routingFallback?: WorkflowRepairRoutingFallback;
  scopeJobs: string[];
}

export class WorkflowRepairService {
  constructor(readonly runtime: WorkflowRuntimeContext) {}

  async createRepair(input: CreateWorkflowRepairInput): Promise<WorkflowRepairRecord> {
    const issueDir = await this.allocateIssueDirectory(input.runDir);
    const repairId = basename(issueDir);
    if (!repairId) {
      throw new WorkflowRecoveryError({
        message: `Unable to resolve repair ID from issue directory: ${issueDir}`,
        code: 'WORKFLOW_REPAIR_ID_INVALID',
        context: { issueDir },
      });
    }

    const issuePath = resolve(issueDir, ISSUE_FILENAME);
    const route = this.resolveRoute(input);
    const now = new Date().toISOString();
    const repair: WorkflowRepairRecord = {
      createdAt: now,
      fixCycle: input.fixCycle,
      issueFile: `${ISSUES_DIRNAME}/${repairId}/${ISSUE_FILENAME}`,
      jobs: route.scopeJobs.map((jobName) => ({ attempts: [], jobName, status: 'pending' })),
      rejectedAt: route.rejected ? now : undefined,
      repairId,
      restartFrom: route.restartFrom,
      routingFallback: route.routingFallback,
      schemaVersion: 1,
      scopeJobs: route.scopeJobs,
      status: route.rejected ? 'rejected' : 'pending',
      updatedAt: now,
      verificationJob: input.emittingJob,
    };

    try {
      getOrThrow(await this.runtime.fs.writeFile(issuePath, input.fixContent, this.runtime.ioContext));
      await this.writeRepair(input.runDir, repair);
      return repair;
    } catch (error) {
      getOrThrow(await this.runtime.fs.remove(issueDir, { force: true, recursive: true }, this.runtime.ioContext));
      throw error;
    }
  }

  async readRepair(runDir: string, repairId: string): Promise<WorkflowRepairRecord> {
    const content = getOrThrow(
      await this.runtime.fs.readTextFile(this.repairPath(runDir, repairId), this.runtime.ioContext),
    );
    return S.decodeUnknownSync(WorkflowRepairRecordSchema)(JSON.parse(content));
  }

  /** Every repair of a run, oldest first. */
  async listRepairs(runDir: string): Promise<WorkflowRepairRecord[]> {
    const issuesDir = resolve(runDir, ISSUES_DIRNAME);
    if (!(await pathExists(this.runtime.fs, issuesDir, this.runtime.ioContext))) return [];
    const ids = getOrThrow(await this.runtime.fs.listDir(issuesDir, this.runtime.ioContext))
      .filter((entry) => entry.kind === 'directory' && /^\d+$/.test(entry.name))
      .map((entry) => entry.name)
      .sort((left, right) => Number(left) - Number(right));
    const repairs: WorkflowRepairRecord[] = [];
    for (const id of ids) {
      if (await pathExists(this.runtime.fs, this.repairPath(runDir, id), this.runtime.ioContext))
        repairs.push(await this.readRepair(runDir, id));
    }
    return repairs;
  }

  async activateRepair(runDir: string, repair: WorkflowRepairRecord): Promise<WorkflowRepairRecord> {
    if (repair.status !== 'pending') {
      return repair;
    }
    return await this.writeStatus(runDir, repair, 'active');
  }

  async resolveRepair(runDir: string, repair: WorkflowRepairRecord): Promise<WorkflowRepairRecord> {
    const now = new Date().toISOString();
    return await this.writeRepair(runDir, {
      ...repair,
      resolvedAt: now,
      status: 'resolved',
      updatedAt: now,
    });
  }

  async supersedeRepair(
    runDir: string,
    repair: WorkflowRepairRecord,
    supersededBy: string,
  ): Promise<WorkflowRepairRecord> {
    const now = new Date().toISOString();
    return await this.writeRepair(runDir, {
      ...repair,
      status: 'superseded',
      supersededAt: now,
      supersededBy,
      updatedAt: now,
    });
  }

  async startJob(
    runDir: string,
    repair: WorkflowRepairRecord,
    jobName: string,
    workflowRunId?: string,
  ): Promise<WorkflowRepairRecord> {
    const jobIndex = repair.jobs.findIndex((job) => job.jobName === jobName);
    if (jobIndex < 0) {
      throw new WorkflowRecoveryError({
        message: `Job "${jobName}" is outside repair ${repair.repairId} scope`,
        code: 'WORKFLOW_REPAIR_SCOPE_ERROR',
        context: { jobName, repairId: repair.repairId },
      });
    }

    const now = new Date().toISOString();
    const jobs = repair.jobs.map((job, index) => {
      if (index !== jobIndex) {
        return job;
      }
      return {
        ...job,
        attempts: [
          ...job.attempts,
          {
            attempt: job.attempts.length + 1,
            startedAt: now,
            status: 'running' as const,
            workflowRunId,
          },
        ],
        status: 'running' as const,
      };
    });

    return await this.writeRepair(runDir, { ...repair, jobs, status: 'active', updatedAt: now });
  }

  async finishJob(
    runDir: string,
    repair: WorkflowRepairRecord,
    jobName: string,
    status: Exclude<WorkflowRepairJobStatus, 'pending' | 'running' | 'skipped'>,
  ): Promise<WorkflowRepairRecord> {
    const now = new Date().toISOString();
    const jobs = repair.jobs.map((job) => {
      if (job.jobName !== jobName) {
        return job;
      }
      const attempts = [...job.attempts];
      const latest = attempts.at(-1);
      if (!latest) {
        throw new WorkflowRecoveryError({
          message: `Repair ${repair.repairId} job "${jobName}" has no running attempt`,
          code: 'WORKFLOW_REPAIR_ATTEMPT_NOT_RUNNING',
          context: { jobName, repairId: repair.repairId },
        });
      }
      attempts[attempts.length - 1] = { ...latest, finishedAt: now, status };
      return { ...job, attempts, status };
    });

    return await this.writeRepair(runDir, { ...repair, jobs, updatedAt: now });
  }

  /**
   * Mark scope jobs the run jumped over as skipped.
   *
   * A forward jump inside an active repair leaves jobs that never ran and never
   * will for this repair. They carry no attempt: an attempt records an
   * execution, and none happened. Recording the decision keeps recovery honest —
   * `resolveRecoveryStart` would otherwise resume at a job the repair
   * deliberately passed by.
   */
  async skipJobs(runDir: string, repair: WorkflowRepairRecord, jobNames: string[]): Promise<WorkflowRepairRecord> {
    const skipped = new Set(jobNames);
    for (const jobName of skipped) {
      if (!repair.jobs.some((job) => job.jobName === jobName)) {
        throw new WorkflowRecoveryError({
          message: `Job "${jobName}" is outside repair ${repair.repairId} scope`,
          code: 'WORKFLOW_REPAIR_SCOPE_ERROR',
          context: { jobName, repairId: repair.repairId },
        });
      }
    }

    const now = new Date().toISOString();
    const jobs = repair.jobs.map((job) => (skipped.has(job.jobName) ? { ...job, status: 'skipped' as const } : job));

    return await this.writeRepair(runDir, { ...repair, jobs, updatedAt: now });
  }

  resolveRecoveryStart(repair: WorkflowRepairRecord): string {
    if (repair.status === 'pending') {
      return repair.restartFrom;
    }

    for (const jobName of repair.scopeJobs) {
      const job = repair.jobs.find((candidate) => candidate.jobName === jobName);
      // A skipped job is as done as a completed one: the repair chose to pass
      // over it, so resuming there would undo that decision.
      if (!job || (job.status !== 'completed' && job.status !== 'skipped')) {
        return jobName;
      }
    }

    return repair.verificationJob;
  }

  private resolveRoute(input: CreateWorkflowRepairInput): ResolveRepairRouteResult {
    if (input.jobOrder.length === 0) {
      throw new WorkflowRecoveryError({
        message: 'Cannot create a workflow repair without jobs',
        code: 'WORKFLOW_REPAIR_EMPTY_JOBS',
      });
    }

    const emittingIndex = input.jobOrder.indexOf(input.emittingJob);
    if (emittingIndex < 0) {
      throw new WorkflowRecoveryError({
        message: `Repair emitter "${input.emittingJob}" is not in the workflow job order`,
        code: 'WORKFLOW_REPAIR_EMITTER_NOT_FOUND',
        context: { emittingJob: input.emittingJob },
      });
    }

    let restartFrom = input.restartFrom;
    let routingFallback: WorkflowRepairRoutingFallback | undefined;
    if (!restartFrom) {
      const fallbackIndex = this.fallbackRestartIndex(input.jobOrder);
      restartFrom = input.jobOrder[fallbackIndex];
      routingFallback = {
        reason: input.invalidTarget ? 'unknown' : 'missing',
        requestedTarget: input.invalidTarget,
        resolvedTarget: restartFrom,
      };
    }

    const restartIndex = input.jobOrder.indexOf(restartFrom);
    if (restartIndex < 0) {
      throw new WorkflowRecoveryError({
        message: `Resolved repair target "${restartFrom}" is not in the workflow job order`,
        code: 'WORKFLOW_REPAIR_TARGET_NOT_FOUND',
        context: { restartFrom },
      });
    }

    const rejected = Boolean(input.invalidTarget) || restartIndex > emittingIndex;
    return {
      rejected,
      restartFrom,
      routingFallback,
      scopeJobs: rejected ? [] : input.jobOrder.slice(restartIndex, emittingIndex + 1),
    };
  }

  private fallbackRestartIndex(jobOrder: string[]): number {
    const developmentIndex = jobOrder.indexOf(DEVELOPMENT_JOB_NAME);
    if (developmentIndex >= 0) {
      return developmentIndex;
    }
    return Math.min(FALLBACK_RESTART_JOB_INDEX, jobOrder.length - 1);
  }

  private async allocateIssueDirectory(runDir: string): Promise<string> {
    const issuesDir = resolve(runDir, ISSUES_DIRNAME);
    getOrThrow(await this.runtime.fs.createDir(issuesDir, { recursive: true }, this.runtime.ioContext));
    const entries = getOrThrow(await this.runtime.fs.listDir(issuesDir, this.runtime.ioContext));
    const highest = entries.reduce((max, entry) => {
      if (entry.kind !== 'directory' || !/^\d+$/.test(entry.name)) {
        return max;
      }
      return Math.max(max, Number(entry.name));
    }, 0);

    for (let next = highest + 1; ; next++) {
      const repairId = String(next).padStart(MINIMUM_REPAIR_ID_WIDTH, '0');
      const issueDir = resolve(issuesDir, repairId);
      try {
        getOrThrow(await this.runtime.fs.createDir(issueDir, undefined, this.runtime.ioContext));
        return issueDir;
      } catch (error) {
        if (errnoCode(error) !== 'EEXIST') {
          throw error;
        }
      }
    }
  }

  private async writeStatus(
    runDir: string,
    repair: WorkflowRepairRecord,
    status: WorkflowRepairRecord['status'],
  ): Promise<WorkflowRepairRecord> {
    const updated = { ...repair, status, updatedAt: new Date().toISOString() };
    return await this.writeRepair(runDir, updated);
  }

  private async writeRepair(runDir: string, repair: WorkflowRepairRecord): Promise<WorkflowRepairRecord> {
    const validated = S.decodeUnknownSync(WorkflowRepairRecordSchema)(repair);
    const targetPath = this.repairPath(runDir, repair.repairId);
    const tempPath = `${targetPath}.${this.runtime.workflowHost.processId}.${Date.now()}.tmp`;
    try {
      getOrThrow(
        await this.runtime.fs.writeFile(tempPath, `${JSON.stringify(validated, null, 2)}\n`, this.runtime.ioContext),
      );
      getOrThrow(await this.runtime.fs.renameFile(tempPath, targetPath, this.runtime.ioContext));
      return validated;
    } catch (error) {
      try {
        getOrThrow(await this.runtime.fs.remove(tempPath, undefined, this.runtime.ioContext));
      } catch (cleanupError) {
        if (errnoCode(cleanupError) !== 'ENOENT') {
          throw cleanupError;
        }
      }
      throw error;
    }
  }

  private repairPath(runDir: string, repairId: string): string {
    return resolve(runDir, ISSUES_DIRNAME, repairId, REPAIR_FILENAME);
  }
}

function toRepairError(operation: string, cause: unknown): WorkflowRecoveryError {
  if (cause instanceof WorkflowRecoveryError) return cause;
  const message = cause instanceof Error ? cause.message : String(cause);
  return new WorkflowRecoveryError({
    message,
    code: 'WORKFLOW_REPAIR_OPERATION_FAILED',
    context: { operation },
    cause,
  });
}

export interface WorkflowRepairEffect {
  createRepair(input: CreateWorkflowRepairInput): Effect.Effect<WorkflowRepairRecord, WorkflowRecoveryError>;
  readRepair(runDir: string, repairId: string): Effect.Effect<WorkflowRepairRecord, WorkflowRecoveryError>;
  listRepairs(runDir: string): Effect.Effect<WorkflowRepairRecord[], WorkflowRecoveryError>;
  activateRepair(
    runDir: string,
    repair: WorkflowRepairRecord,
  ): Effect.Effect<WorkflowRepairRecord, WorkflowRecoveryError>;
  resolveRepair(
    runDir: string,
    repair: WorkflowRepairRecord,
  ): Effect.Effect<WorkflowRepairRecord, WorkflowRecoveryError>;
  supersedeRepair(
    runDir: string,
    repair: WorkflowRepairRecord,
    supersededBy: string,
  ): Effect.Effect<WorkflowRepairRecord, WorkflowRecoveryError>;
  startJob(
    runDir: string,
    repair: WorkflowRepairRecord,
    jobName: string,
    workflowRunId?: string,
  ): Effect.Effect<WorkflowRepairRecord, WorkflowRecoveryError>;
  finishJob(
    runDir: string,
    repair: WorkflowRepairRecord,
    jobName: string,
    status: Exclude<WorkflowRepairJobStatus, 'pending' | 'running' | 'skipped'>,
  ): Effect.Effect<WorkflowRepairRecord, WorkflowRecoveryError>;
  skipJobs(
    runDir: string,
    repair: WorkflowRepairRecord,
    jobNames: string[],
  ): Effect.Effect<WorkflowRepairRecord, WorkflowRecoveryError>;
  resolveRecoveryStart(repair: WorkflowRepairRecord): string;
}

export function makeWorkflowRepairEffect(service: WorkflowRepairService): WorkflowRepairEffect {
  const wrap = <A>(operation: string, run: () => Promise<A>): Effect.Effect<A, WorkflowRecoveryError> =>
    Effect.tryPromise({
      try: run,
      catch: (cause) => toRepairError(operation, cause),
    });

  return {
    createRepair: (input) => wrap('createRepair', () => service.createRepair(input)),
    readRepair: (runDir, repairId) => wrap('readRepair', () => service.readRepair(runDir, repairId)),
    listRepairs: (runDir) => wrap('listRepairs', () => service.listRepairs(runDir)),
    activateRepair: (runDir, repair) => wrap('activateRepair', () => service.activateRepair(runDir, repair)),
    resolveRepair: (runDir, repair) => wrap('resolveRepair', () => service.resolveRepair(runDir, repair)),
    supersedeRepair: (runDir, repair, supersededBy) =>
      wrap('supersedeRepair', () => service.supersedeRepair(runDir, repair, supersededBy)),
    startJob: (runDir, repair, jobName, workflowRunId) =>
      wrap('startJob', () => service.startJob(runDir, repair, jobName, workflowRunId)),
    finishJob: (runDir, repair, jobName, status) =>
      wrap('finishJob', () => service.finishJob(runDir, repair, jobName, status)),
    skipJobs: (runDir, repair, jobNames) => wrap('skipJobs', () => service.skipJobs(runDir, repair, jobNames)),
    resolveRecoveryStart: (repair) => service.resolveRecoveryStart(repair),
  };
}

export function WorkflowRepairLayer(runtime: WorkflowRuntimeContext): Layer.Layer<WorkflowRepair> {
  return Layer.effect(
    WorkflowRepair,
    Effect.sync(() => new WorkflowRepairService(runtime)),
  );
}

export const WorkflowRepairLive: Layer.Layer<WorkflowRepair, never, WorkflowRuntimeEnv> = Layer.effect(
  WorkflowRepair,
  Effect.gen(function* () {
    const runtime = yield* WorkflowRuntimeEnv;
    return new WorkflowRepairService(runtime);
  }),
);
