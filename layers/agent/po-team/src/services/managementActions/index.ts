/**
 * Session-scoped management over in-memory run projections and typed controls.
 * Live status and control never read or write filesystem mailboxes.
 */

import type { PoChildSessionInput } from '@agimon-ai/po-core/childSession';

import { PoTeamExpectedError } from '../../dataTypes/teamErrors';
import type { AsyncRunStatus } from '../asyncExecution';
import {
  TERMINAL_ASYNC_JOB_STATES,
  type AsyncJobTrackerContract,
  type TrackedAsyncJob,
  type TrackedAsyncJobsContract,
} from '../asyncJobTracker';
import type { ExternalProcessIpc } from '../externalProcessIpc';
import { type NativeRunCoordinatorContract, parseRunIdentity } from '../nativeRunCoordinator';
import type { NativeTeamChannelContract, TeamObserver } from '../nativeTeamChannel';
import type { SessionScope } from '../sessionPaths';

export interface StatusActionResult {
  runId: string;
  runDir: string | undefined;
  resultPath?: string;
  claimed: boolean;
  status: AsyncRunStatus | undefined;
}

export interface ListActionResult {
  runs: TrackedAsyncJob[];
}

export interface ControlActionResult {
  requestId: string;
}

export interface SteerActionResult {
  requestId: string;
  index: number;
  state: 'delivered' | 'failed' | 'pending' | 'resumed';
  message: string;
}

export interface ManagementActionsContract {
  bindSessionScope(scope: SessionScope): void;
  releaseSessionScope?(scope: SessionScope): void;
  status(id: string): StatusActionResult;
  statusAsync?(id: string): Promise<StatusActionResult>;
  list(): ListActionResult;
  interrupt(id: string, reason?: string): Promise<ControlActionResult>;
  stop(id: string, reason?: string): Promise<ControlActionResult>;
  steer(
    id: string,
    message: PoChildSessionInput,
    targetIndex?: number,
    signal?: AbortSignal,
  ): Promise<SteerActionResult>;
  /**
   * Steers a running run, and continues a finished native run on its own conversation with the message instead. Only
   * the main agent's and person's steers resume; Po's own notices use `steer`, so they never revive a finished run.
   */
  steerOrResume?(id: string, message: PoChildSessionInput, signal?: AbortSignal): Promise<SteerActionResult>;
}

function statusProjection(job: TrackedAsyncJob): AsyncRunStatus {
  const now = job.updatedAt ?? job.startedAt ?? Date.now();
  return {
    version: 1,
    runId: job.runId,
    agent: job.agent ?? 'unknown',
    ...(job.task === undefined ? {} : { task: job.task }),
    cwd: job.cwd ?? '',
    ...(job.runtime === undefined ? {} : { runtime: job.runtime }),
    state: job.status as AsyncRunStatus['state'],
    startedAt: job.startedAt ?? now,
    lastUpdate: now,
    ...(job.error === undefined ? {} : { error: job.error }),
    ...(job.activityState === undefined ? {} : { activityState: job.activityState }),
    ...(job.attentionReason === undefined ? {} : { attentionReason: job.attentionReason }),
    ...(job.sessionFile === undefined ? {} : { sessionFile: job.sessionFile }),
    ...(job.summary === undefined ? {} : { summary: job.summary }),
    ...(job.tokens === undefined ? {} : { tokens: job.tokens }),
    ...(job.cost === undefined ? {} : { cost: job.cost }),
    ...(job.currentTool === undefined ? {} : { currentTool: job.currentTool }),
    ...(job.toolCount === undefined ? {} : { toolCount: job.toolCount }),
  };
}

export class ManagementActions implements ManagementActionsContract {
  private scope: SessionScope | undefined;

  constructor(
    private readonly jobs: AsyncJobTrackerContract,
    private readonly nativeRuns?: NativeRunCoordinatorContract,
    private readonly externalProcesses?: ExternalProcessIpc,
    private readonly teamChannel?: Pick<NativeTeamChannelContract, 'createNativeChildIntercom'>,
    private readonly observe?: TeamObserver,
  ) {}

  bindSessionScope(scope: SessionScope): void {
    if (this.scope && this.scope.scopeKey !== scope.scopeKey) {
      throw new Error('Team management scope is immutable for the active session runtime.');
    }
    this.scope = scope;
  }

  releaseSessionScope(scope: SessionScope): void {
    if (this.scope?.scopeKey === scope.scopeKey) this.scope = undefined;
  }

  private requireScope(): SessionScope {
    if (!this.scope) throw new Error('Team management requires an admitted session scope.');
    return this.scope;
  }

  private sessionJobs(): TrackedAsyncJobsContract {
    const scope = this.requireScope();
    return this.jobs.forSession(scope.rootSessionId, scope);
  }

  private resolveJob(id: string): TrackedAsyncJob | undefined {
    const runs = this.sessionJobs().list();
    const exact = runs.find((run) => run.runId === id);
    if (exact) return exact;
    const matches = runs.filter((run) => run.runId.startsWith(id));
    if (matches.length === 1) return matches[0];
    if (matches.length > 1) {
      throw new PoTeamExpectedError({
        code: 'run_not_found',
        detail: `Multiple current-session runs match '${id}'.`,
        retryable: false,
        recovery: 'Retry with a longer run id.',
      });
    }
    return undefined;
  }

  private requireActiveJob(id: string): TrackedAsyncJob {
    const job = this.resolveJob(id);
    if (!job) {
      throw new PoTeamExpectedError({
        code: 'run_not_found',
        detail: `No active run matches '${id}'.`,
        retryable: false,
        recovery:
          'Call team.runs() in code mode, or subagent({"action":"status"}) without it, and retry with an exact run id.',
      });
    }
    return job;
  }

  status(id: string): StatusActionResult {
    const job = this.resolveJob(id);
    return {
      runId: job?.runId ?? id,
      runDir: undefined,
      resultPath: undefined,
      claimed: false,
      status: job ? statusProjection(job) : undefined,
    };
  }

  async statusAsync(id: string): Promise<StatusActionResult> {
    const live = this.status(id);
    if (live.status || !this.nativeRuns?.reported) return live;
    // The tracker forgets a finished run after a restart or its retention; the run's outcome stays stored.
    const run = await this.nativeRuns.reported(id);
    if (!run?.state) return live;
    return {
      ...live,
      status: statusProjection({ runId: id, agent: run.agent, task: run.task, status: run.state, native: true }),
    };
  }

  list(): ListActionResult {
    return { runs: this.sessionJobs().list() };
  }

  async interrupt(id: string, reason?: string): Promise<ControlActionResult> {
    return this.stopWithCommand(id, 'interrupt', reason);
  }

  async stop(id: string, reason?: string): Promise<ControlActionResult> {
    return this.stopWithCommand(id, 'stop', reason);
  }

  private async stopWithCommand(
    id: string,
    command: 'interrupt' | 'stop',
    reason?: string,
  ): Promise<ControlActionResult> {
    const scope = this.requireScope();
    const job = this.requireActiveJob(id);
    const requestId = crypto.randomUUID();
    if (job.native) {
      if (!this.nativeRuns?.get(scope.rootSessionId, job.runId)) {
        throw new PoTeamExpectedError({
          code: 'run_not_found',
          detail: `Native run '${job.runId}' is no longer active.`,
          retryable: false,
          recovery: 'List active runs and retry with a current run id.',
        });
      }
      await this.nativeRuns.stop(scope.rootSessionId, job.runId, reason);
      return { requestId };
    }
    if (!this.externalProcesses?.has(scope, job.runId)) {
      throw new PoTeamExpectedError({
        code: 'run_not_found',
        detail: `External run '${job.runId}' is no longer active.`,
        retryable: false,
        recovery: 'List active runs and retry with a current run id.',
      });
    }
    await this.externalProcesses.control(scope, job.runId, { command, requestId, ...(reason ? { reason } : {}) });
    return { requestId };
  }

  async steerOrResume(id: string, message: PoChildSessionInput, signal?: AbortSignal): Promise<SteerActionResult> {
    const scope = this.requireScope();
    // A run the tracker no longer lists may still be a stored finished run that can resume.
    const job = this.resolveJob(id) ?? (await this.reportedJob(id)) ?? this.requireActiveJob(id);
    const finished = job.status !== undefined && TERMINAL_ASYNC_JOB_STATES.has(job.status);
    if (!job.native || !finished || !this.nativeRuns?.resume || this.nativeRuns.get(scope.rootSessionId, job.runId)) {
      const steered = await this.steer(job.runId, message, undefined, signal);
      this.observe?.('po_team.steer', { outcome: steered.state });
      return steered;
    }
    const teamTask = await this.resume(scope, job, message);
    this.observe?.('po_team.steer', { outcome: 'resumed' });
    const reminder = teamTask ? ` It still works on task #${teamTask.id} (${teamTask.subject}); update that task.` : '';
    return {
      requestId: crypto.randomUUID(),
      index: 0,
      state: 'resumed',
      message: `The finished run continues on its own conversation; its completion arrives like a new run.${reminder}`,
    };
  }

  async steer(
    id: string,
    message: PoChildSessionInput,
    targetIndex?: number,
    signal?: AbortSignal,
  ): Promise<SteerActionResult> {
    const scope = this.requireScope();
    const job = this.requireActiveJob(id);
    const requestId = crypto.randomUUID();
    const index = targetIndex ?? 0;
    if (job.native) {
      if (!this.nativeRuns?.get(scope.rootSessionId, job.runId)) {
        throw new PoTeamExpectedError({
          code: 'run_not_found',
          detail: `Native run '${job.runId}' is no longer active.`,
          retryable: false,
          recovery: 'List active runs and retry with a current run id.',
        });
      }
      await this.nativeRuns.steer(scope.rootSessionId, job.runId, message, signal);
      return { requestId, index, state: 'delivered', message: 'Native child accepted the steer request.' };
    }
    if (!this.externalProcesses?.has(scope, job.runId)) {
      throw new PoTeamExpectedError({
        code: 'run_not_found',
        detail: `External run '${job.runId}' is no longer active.`,
        retryable: false,
        recovery: 'List active runs and retry with a current run id.',
      });
    }
    const acknowledgement = await this.externalProcesses.control(scope, job.runId, {
      command: 'steer',
      requestId,
      // An external CLI keeps no transcript of ours to attribute in, so it gets the text alone.
      message: typeof message === 'string' ? message : message.text,
      targetIndex: index,
    });
    if (!acknowledgement) {
      return { requestId, index, state: 'pending', message: 'No child acknowledgment arrived within 3 seconds.' };
    }
    return {
      requestId,
      index,
      state: acknowledgement.state,
      message: acknowledgement.message,
    };
  }

  /** A run the tracker already forgot, such as after a restart, still resumes from its stored outcome. */
  private async reportedJob(id: string): Promise<TrackedAsyncJob | undefined> {
    const run = await this.nativeRuns?.reported?.(id);
    if (!run?.state) return undefined;
    return { runId: id, agent: run.agent, task: run.task, status: run.state, native: true };
  }

  private async resume(
    scope: SessionScope,
    job: TrackedAsyncJob,
    message: PoChildSessionInput,
  ): Promise<{ id: string; subject: string } | undefined> {
    const agent = job.agent ?? 'subagent';
    const task = job.task ?? (typeof message === 'string' ? message : message.text);
    const stored = parseRunIdentity((await this.nativeRuns?.reported?.(job.runId))?.meta);
    // A background resume would attach intercom and detach the child from its owning script.
    if (stored?.awaited) {
      throw new PoTeamExpectedError({
        code: 'not_resumable',
        detail: `Run '${job.runId}' belongs to team.run and cannot resume in the background.`,
        retryable: false,
        recovery: `Continue it with team.run({ resumeRunId: "${job.runId}", task: "<next step>" }).`,
      });
    }
    // Keep the po-task link, so the resumed completion still names the task it updates.
    const teamTask = stored?.teamTask;
    const projection = this.nativeRuns?.status(scope.rootSessionId, job.runId);
    const purpose = stored?.purpose ?? job.purpose;
    const name = job.identity ?? stored?.identity;
    const identity = name
      ? {
          identity: name,
          inline: job.inline ?? stored?.inline ?? false,
          ...(purpose ? { purpose } : {}),
          ...(projection?.agentDescription ? { agentDescription: projection.agentDescription } : {}),
          ...(projection?.agentFilePath ? { agentFilePath: projection.agentFilePath } : {}),
          ...(teamTask ? { teamTask } : {}),
          // Keep the launch provenance, so a resumed leg is tagged like its first launch.
          ...(stored?.originModes ? { originModes: stored.originModes } : {}),
          ...(stored?.planFlavor ? { planFlavor: stored.planFlavor } : {}),
        }
      : undefined;
    const intercom =
      purpose === 'background-review'
        ? undefined
        : this.teamChannel?.createNativeChildIntercom({
            rootSessionId: scope.rootSessionId,
            agent,
            ...(identity ? { identity: identity.identity, inline: identity.inline } : {}),
            runId: job.runId,
            task: { id: job.runId, subject: task },
          });
    try {
      await this.nativeRuns!.resume!(
        scope.rootSessionId,
        scope,
        { runId: job.runId, agent, task, cwd: job.cwd ?? '' },
        message,
        identity,
        intercom,
      );
    } catch (error) {
      intercom?.dispose?.();
      throw error;
    }
    return teamTask;
  }
}
