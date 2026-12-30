import { Effect, Exit, Layer } from 'effect';

import { type WorkflowBoundaryFailure, WorkflowRefusal } from '../../dataTypes/workflowBoundaryFailure';
import type { Workflow } from '../../schemas/workflowEngine';
import { STEP_PANE_REF_KIND } from '../../types/webWorkflows';
import { killRunServices } from '../BackgroundServiceManager';
import { workflowRoleRequirements } from '../jobIdentity';
import { NativeTerminalService } from '../NativeTerminalService';
import type { WorkflowNativeTerminal } from '../NativeTerminalService/types';
import { RunWorkflowService, type RunWorkflowInput } from '../RunWorkflowService';
import { isAbsolute, relative, resolve } from '../workflowHost/path';
import { runWorkflowBoundary, type WorkflowInvocation } from '../workflowInvocation';
import {
  RecoverWorkflow,
  RunWorkflow,
  WorkflowNativeTerminal as WorkflowNativeTerminalTag,
  WorkflowParser,
  WorkflowRegistry,
  WorkflowRepair,
  WorkflowRuntimeEnv,
} from '../workflowLayers';
import { librarySourceOf } from '../workflowLibrary';
import { WorkflowParserService } from '../WorkflowParserService';
import type { WorkflowRecoveryPolicy } from '../workflowRecoverySettings/type';
import { workflowLaunchFingerprint, WorkflowRegistryService } from '../WorkflowRegistryService';
import { WorkflowRepairService } from '../WorkflowRepairService';
import { assertWorkflowEnvironment, createUnmountedWorkflowInvocation, workflowPromise } from '../workflowRuntime';
import type { WorkflowRuntimeContext } from '../workflowRuntime/type';
import type { RecoverWorkflowHooks, RecoverWorkflowInput, RecoverWorkflowResult } from './types';

const ERROR_STAGE = 'error';
const FIX_FRONTMATTER_DELIMITER = '---';
const FIX_RESTART_FROM_KEY = 'restart-from';
const FIX_STATUS_KEY = 'status';
const FIX_TERMINAL_TARGET = 'stop';
const REPAIR_TRIAGE_JOB_NAME = 'repair-triage';
const PO_SESSION_ENV = 'PO_SESSION_ID';
const PINNED_RECOVERY_UNAVAILABLE = 'Pinned profile workflow recovery is unavailable.';

/**
 * RecoverWorkflowService reconstructs and replays failed workflow runs.
 */
export class RecoverWorkflowService {
  readonly #registry: WorkflowRegistryService;
  readonly #parser: WorkflowParserService;
  readonly #repairService: WorkflowRepairService;
  readonly #nativeTerminal: WorkflowNativeTerminal | undefined;

  /**
   * Creates a new RecoverWorkflowService instance.
   *
   * A delegated replay gets the owner from its registry-issued recovery claim,
   * so a CLI caller cannot choose another Pi session's identity.
   */
  constructor(
    readonly runtime: WorkflowRuntimeContext,
    registry = new WorkflowRegistryService(runtime),
    private runner = new RunWorkflowService(undefined, { registry, runtime }),
    parser = new WorkflowParserService(runtime),
    repairService = new WorkflowRepairService(runtime),
    private hooks: RecoverWorkflowHooks = {},
    nativeTerminal?: WorkflowNativeTerminal,
    private readonly invocation?: WorkflowInvocation,
  ) {
    this.#registry = registry;
    this.#parser = parser;
    this.#repairService = repairService;
    this.#nativeTerminal = nativeTerminal;
  }

  private resolveInvocation(): WorkflowInvocation {
    return this.invocation ?? this.runtime.invocation ?? createUnmountedWorkflowInvocation();
  }

  /**
   * Recover a failed workflow run from registry metadata.
   */
  async recover(input: RecoverWorkflowInput): Promise<RecoverWorkflowResult> {
    return runWorkflowBoundary(this.resolveInvocation(), 'workflow.recover', this.recoverEffect(input));
  }

  recoverEffect(
    input: RecoverWorkflowInput,
  ): Effect.Effect<RecoverWorkflowResult, WorkflowRefusal | WorkflowBoundaryFailure> {
    return this.recoverWithOwnerEffect(input);
  }

  /** Trusted embedding entry point; owner identity is never part of MCP/CLI input. */
  async recoverForSession(input: RecoverWorkflowInput, ownerSessionId: string): Promise<RecoverWorkflowResult> {
    return runWorkflowBoundary(
      this.resolveInvocation(),
      'workflow.recover_for_session',
      this.recoverForSessionEffect(input, ownerSessionId),
    );
  }

  recoverForSessionEffect(
    input: RecoverWorkflowInput,
    ownerSessionId: string,
  ): Effect.Effect<RecoverWorkflowResult, WorkflowRefusal | WorkflowBoundaryFailure> {
    return this.recoverWithOwnerEffect(input, ownerSessionId);
  }

  /** Read-only reconstruction reused by admission validation; no claim, process cleanup, or runner call. */
  prepareRecovery(input: RecoverWorkflowInput): Promise<RunWorkflowInput> {
    return runWorkflowBoundary(
      this.resolveInvocation(),
      'workflow.prepare_recovery',
      this.prepareRecoveryEffect(input),
    );
  }

  prepareRecoveryEffect(
    input: RecoverWorkflowInput,
  ): Effect.Effect<RunWorkflowInput, WorkflowRefusal | WorkflowBoundaryFailure> {
    return Effect.gen({ self: this }, function* () {
      const record = yield* workflowPromise(() =>
        this.#registry.readRunByKey(input.workspace, ERROR_STAGE, input.runKey),
      );
      if (this.hooks.expectedRunId !== undefined && record.runId !== this.hooks.expectedRunId)
        return yield* new WorkflowRefusal({ message: 'Workflow recovery generation changed.' });
      return yield* this.#buildReplay(
        input,
        undefined,
        record.admission?.ownerSessionId,
        record,
        yield* workflowPromise(() => this.#editPolicy()),
      );
    });
  }

  /** Read once per recovery. A host that shares no settings leaves edit checks off, the default. */
  async #editPolicy(): Promise<WorkflowRecoveryPolicy> {
    return (await this.runtime.recoverySettings?.().policy(this.runtime)) ?? { checkEdits: false, source: 'default' };
  }

  async #recoverClaimed(
    replay: RunWorkflowInput,
    authorizeRegistration?: RunWorkflowInput['authorizeRegistration'],
  ): Promise<RecoverWorkflowResult> {
    return this.runner.run({
      ...replay,
      authorizeRegistration,
      onRegistered: (registration) => this.hooks.onRegistered?.(registration, replay),
      onConfigChanged: (registration) => this.hooks.onConfigChanged?.(registration, replay),
    });
  }

  private recoverWithOwnerEffect(
    input: RecoverWorkflowInput,
    ownerSessionId?: string,
  ): Effect.Effect<RecoverWorkflowResult, WorkflowRefusal | WorkflowBoundaryFailure> {
    return Effect.gen({ self: this }, function* () {
      const record = yield* workflowPromise(() =>
        this.#registry.readRunByKey(input.workspace, ERROR_STAGE, input.runKey),
      );
      if (this.hooks.expectedRunId !== undefined && record.runId !== this.hooks.expectedRunId)
        return yield* new WorkflowRefusal({ message: 'Workflow recovery generation changed.' });
      if (record.admission && ownerSessionId !== record.admission.ownerSessionId)
        return yield* new WorkflowRefusal({
          message: 'Managed workflow recovery must run in its original owner session.',
        });
      const isSessionRun =
        record.admission !== undefined ||
        record.environmentBinding !== undefined ||
        (ownerSessionId !== undefined && Boolean(this.runtime.environment?.isAvailable()));
      if (isSessionRun) {
        yield* workflowPromise(() =>
          assertWorkflowEnvironment(this.runtime, record.environmentBinding, {
            requireBinding: true,
            signal: this.runtime.workflowSignal,
          }),
        );
      }
      const durable = this.runtime.workflowHost.durable;
      const pinned = durable?.registerLaunchAuthority !== undefined;
      const prepareAuthority =
        pinned && ownerSessionId && durable?.prepareRecoveryAuthority
          ? (previous: typeof record) =>
              durable.prepareRecoveryAuthority!(
                previous.runId!,
                ownerSessionId,
                workflowLaunchFingerprint(previous),
                previous.wait,
              )
          : undefined;
      if (
        pinned &&
        !(input.dryRun ?? record.dryRun) &&
        (!this.hooks.authorizePinnedCheckpoint ||
          !this.hooks.expectedRunId ||
          !prepareAuthority ||
          record.dryRun ||
          input.recoveryClaimId !== undefined ||
          input.runner !== undefined ||
          this.hooks.admission !== undefined)
      )
        return yield* new WorkflowRefusal({ message: PINNED_RECOVERY_UNAVAILABLE });
      // The setting a later Help change cannot alter halfway: preflight and the run judge an edit alike.
      const editPolicy = yield* workflowPromise(() => this.#editPolicy());
      // Reconstruct and revalidate frozen evidence before any recovery claim or process cleanup.
      const preview = yield* this.#buildReplay(input, undefined, ownerSessionId, record, editPolicy);
      yield* workflowPromise(() => this.runner.prepareAllocation(preview));
      if (input.dryRun || record.dryRun) return yield* workflowPromise(() => this.#recoverClaimed(preview));

      return yield* Effect.acquireUseRelease(
        workflowPromise(() =>
          input.recoveryClaimId
            ? this.#registry.adoptRunRecoveryClaim(record.workspace, record.runKey, input.recoveryClaimId)
            : this.#registry.claimRunRecovery(record.workspace, record.runKey, ownerSessionId),
        ),
        (claim) =>
          Effect.gen({ self: this }, function* () {
            const adopted = input.recoveryClaimId
              ? claim
              : yield* workflowPromise(async () =>
                  this.#registry.adoptRunRecoveryClaim(record.workspace, record.runKey, claim.claimId),
                );
            const current = yield* workflowPromise(async () =>
              this.#registry.readRunByKey(record.workspace, ERROR_STAGE, record.runKey),
            );
            if (!current.runId || current.runId !== record.runId || current.runId !== adopted.runId)
              return yield* new WorkflowRefusal({
                message: 'Workflow recovery generation changed after claiming.',
              });
            if (
              current.admission !== undefined ||
              current.environmentBinding !== undefined ||
              (ownerSessionId !== undefined && Boolean(this.runtime.environment?.isAvailable()))
            ) {
              yield* workflowPromise(() =>
                assertWorkflowEnvironment(this.runtime, current.environmentBinding, {
                  requireBinding: true,
                  signal: this.runtime.workflowSignal,
                }),
              );
            }
            // An abandon takes the same recovery claim, so the post-claim record is authoritative.
            if (current.admission?.settlement?.outcome === 'abandoned')
              return yield* new WorkflowRefusal({
                message: `Workflow run "${record.workspace}/${record.runKey}" was abandoned and cannot be recovered`,
              });
            if (
              pinned &&
              (!current.configuration ||
                current.admission !== undefined ||
                current.allocation !== undefined ||
                (current.wait !== undefined &&
                  (current.wait.parkedRunId !== current.runId || current.wait.blocked !== undefined)) ||
                current.secretFile !== undefined ||
                current.activeRepairId !== undefined ||
                current.fixLoopCycle !== undefined ||
                durable?.interruptionReason?.(current.runKey) !== undefined ||
                this.hooks.authorizePinnedCheckpoint?.(current) !== true)
            )
              return yield* new WorkflowRefusal({ message: PINNED_RECOVERY_UNAVAILABLE });
            const authorizeRegistration = prepareAuthority
              ? yield* workflowPromise(() => prepareAuthority(current))
              : undefined;
            // A parked run's Stop clears its wait under the same claim, so only the post-claim wait resumes in place.
            const replayRecord = pinned ? current : { ...record, wait: current.wait };
            const replay = pinned
              ? yield* this.#buildReplay(input, claim.claimId, claim.ownerSessionId, replayRecord, editPolicy)
              : undefined;
            const runDir = yield* workflowPromise(async () => this.#registry.runDirectoryFor(record));
            const progress = yield* workflowPromise(async () => this.#registry.readProgress(record.runId!));
            const paneRefs = progress.flatMap((event) =>
              event.ref?.kind === STEP_PANE_REF_KIND ? [event.ref.id] : [],
            );
            if (paneRefs.length)
              yield* workflowPromise(async () =>
                (this.#nativeTerminal ?? new NativeTerminalService(this.runtime)).killRunPanes(record.runId!, paneRefs),
              );
            yield* workflowPromise(async () => killRunServices(this.runtime, runDir));
            const prepared =
              replay ??
              (yield* this.#buildReplay(input, claim.claimId, claim.ownerSessionId, replayRecord, editPolicy));
            // Once dispatched, wait for acknowledgement before deciding whether the claim is still ours.
            return yield* Effect.uninterruptible(
              workflowPromise(() => this.#recoverClaimed(prepared, authorizeRegistration)),
            );
          }),
        (claim, exit) =>
          Exit.isFailure(exit)
            ? workflowPromise(() =>
                this.#registry.releaseRunRecoveryClaim(record.workspace, record.runKey, claim.claimId),
              )
            : Effect.void,
      );
    });
  }

  #buildReplay(
    input: RecoverWorkflowInput,
    recoveryClaimId: string | undefined,
    claimedOwnerSessionId: string | undefined,
    record: Awaited<ReturnType<WorkflowRegistryService['readRunByKey']>>,
    editPolicy: WorkflowRecoveryPolicy,
  ) {
    return Effect.gen({ self: this }, function* () {
      const activeRepair = record.activeRepairId
        ? yield* workflowPromise(async () =>
            this.#registry.readRunRepair(record.workspace, ERROR_STAGE, record.runKey, record.activeRepairId!),
          )
        : undefined;
      if (activeRepair && !['pending', 'active'].includes(activeRepair.status)) {
        return yield* new WorkflowRefusal({
          message: `Workflow run "${record.workspace}/${record.runKey}" points to non-active repair ${activeRepair.repairId} (${activeRepair.status})`,
        });
      }

      if (record.worktreePath) {
        return yield* new WorkflowRefusal({
          message: `Workflow run "${record.workspace}/${record.runKey}" ran in an engine-owned worktree, which is no longer supported. Launch it fresh.`,
        });
      }
      // The definition this run last ran, saved with it. Only a record from before snapshots needs the file.
      const saved = record.configuration?.workflow as Workflow | undefined;
      const workflow =
        saved ?? (yield* workflowPromise(async () => this.#parser.parseWorkflowFile(record.workflowPath)));
      const repairTriageFailed = record.failedJob === REPAIR_TRIAGE_JOB_NAME && Boolean(workflow.repair);
      const fallbackRepairFailed = Boolean(
        activeRepair && !workflow.repair && record.failedJob && activeRepair.scopeJobs.includes(record.failedJob),
      );
      const terminalStopAuthorized = repairTriageFailed || fallbackRepairFailed;
      const terminalFixContent =
        activeRepair && !terminalStopAuthorized
          ? null
          : yield* workflowPromise(async () =>
              this.#registry.readRunFixContent(record.workspace, ERROR_STAGE, record.runKey),
            );
      const terminalFix = terminalFixContent ? this.#parseTerminalFix(terminalFixContent, terminalStopAuthorized) : {};
      if (terminalFix.terminal) {
        return yield* new WorkflowRefusal({
          message: `Workflow run "${record.workspace}/${record.runKey}" has a terminal fix request and cannot be recovered`,
        });
      }
      if (record.admission?.settlement?.outcome === 'abandoned') {
        return yield* new WorkflowRefusal({
          message: `Workflow run "${record.workspace}/${record.runKey}" was abandoned and cannot be recovered`,
        });
      }
      const pinned = this.runtime.workflowHost.durable?.registerLaunchAuthority !== undefined;
      const explicitRestartFrom = this.hooks.restartFrom;
      if (explicitRestartFrom !== undefined) {
        // The host passes this hook after the recovery approval gate, never from raw workflow input.
        if (pinned) return yield* new WorkflowRefusal({ message: PINNED_RECOVERY_UNAVAILABLE });
        if (record.wait !== undefined)
          return yield* new WorkflowRefusal({
            message: `Run ${record.runKey} is parked on approval and cannot be rewound with restartFrom.`,
          });
        if (activeRepair !== undefined || record.activeRepairId !== undefined)
          return yield* new WorkflowRefusal({
            message: `Run ${record.runKey} has an active repair and cannot be rewound with restartFrom.`,
          });
      }
      const fixRestartFrom = explicitRestartFrom ?? terminalFix.restartFrom;
      if (pinned && recoveryClaimId !== undefined && fixRestartFrom !== undefined)
        return yield* new WorkflowRefusal({ message: PINNED_RECOVERY_UNAVAILABLE });
      // A parked run resumes in the job it waits in.
      const recoveredJob =
        record.wait?.job ??
        (activeRepair ? this.#repairService.resolveRecoveryStart(activeRepair) : (fixRestartFrom ?? record.failedJob));

      if (!recoveredJob) {
        return yield* new WorkflowRefusal({
          message: `Workflow run "${record.workspace}/${record.runKey}" does not include a recoverable failed job`,
        });
      }

      const runner = input.runner ?? record.runner ?? record.cliAgent;
      if (
        [runner, record.command].some(
          (value) => value !== undefined && ['claude', 'claude-code', 'codex', 'antigravity'].includes(value),
        )
      ) {
        return yield* new WorkflowRefusal({
          message: 'Retired workflow execution cannot be replayed. Select a supported runner explicitly.',
        });
      }
      const originalJob = fixRestartFrom && !activeRepair ? undefined : record.job;
      const jobOrder = this.#parser.resolveJobOrder(workflow.jobs, originalJob ?? null);
      if (!jobOrder.includes(recoveredJob)) {
        return yield* new WorkflowRefusal({
          message: `Workflow run "${record.workspace}/${record.runKey}" recovery target "${recoveredJob}" is not in the workflow job order`,
        });
      }

      const ownerSessionId = record.admission?.ownerSessionId ?? claimedOwnerSessionId?.trim();
      const admissionId = crypto.randomUUID();
      // The new generation reuses the association, so its coordinator keeps what it holds. It never
      // inherits the previous generation's settlement: it is owed its own.
      const { settlement: _settlement, ...inherited } = record.admission ?? {};
      const admission =
        this.hooks.admission ??
        (record.admission
          ? {
              ...inherited,
              ownerSessionId: record.admission.ownerSessionId,
              launcherSessionId: record.admission.launcherSessionId,
              attemptId: `recover:${admissionId}`,
              admissionId,
              reason: this.hooks.reason ?? 'recover',
              previousRun: this.#registry.runRef(record),
              binding: record.admission.binding
                ? { ...record.admission.binding, epoch: { admissionId, operationId: crypto.randomUUID() } }
                : undefined,
            }
          : undefined);
      if (
        record.admission &&
        admission &&
        (admission.ownerSessionId !== record.admission.ownerSessionId ||
          admission.launcherSessionId !== record.admission.launcherSessionId ||
          JSON.stringify(admission.binding?.association) !== JSON.stringify(record.admission.binding?.association))
      )
        return yield* new WorkflowRefusal({ message: 'Workflow recovery policy ownership changed.' });
      const envOverrides = ownerSessionId ? { [PO_SESSION_ENV]: ownerSessionId } : undefined;
      const byOwner = !pinned && this.hooks.byOwner === true;
      const dryRun = input.dryRun ?? record.dryRun;
      // A dry run changes nothing, so it spends none of the run's recoveries.
      const recoveries = (record.recoveries ?? 0) + (byOwner && !dryRun ? 1 : 0);
      // Only a roleless run launched from the file now at its path may adopt an edit to it: role assignments were
      // admitted for one definition, and a run handed to another session's checkout ran its launcher's copy.
      const handed =
        record.admission !== undefined && record.admission.ownerSessionId !== record.admission.launcherSessionId;
      // ponytail: provenance is lexical, from where the path points today; a stored set or a path outside this
      // checkout keeps the saved copy. Record the definition source on the run if this needs to survive moves.
      const fromRepository = relative(this.runtime.cwd, resolve(this.runtime.cwd, record.workflowPath));
      const adoptDefinition =
        byOwner &&
        !handed &&
        librarySourceOf(record.workflowPath, this.runtime.library) === undefined &&
        !fromRepository.startsWith('..') &&
        !isAbsolute(fromRepository) &&
        (record.allocation ?? record.admission?.allocation) === undefined &&
        workflowRoleRequirements(workflow).roles.length === 0;
      const replay: RunWorkflowInput = {
        admission,
        runner,
        command: record.command,
        choice: record.choice,
        profile: record.profile,
        team: record.team,
        allocation: record.allocation,
        assignments: record.allocation?.assignments,
        workflowPath: record.workflowPath,
        job: recoveredJob,
        inputs: record.inputs,
        env: envOverrides ? { ...record.env, ...envOverrides } : record.env,
        secretFile: record.secretFile,
        ...(record.environmentBinding === undefined ? {} : { environmentBinding: record.environmentBinding }),
        dryRun,
        continueOnError: record.continueOnError,
        prompt: record.prompt,
        name: record.displayName,
        workspace: record.workspace,
        helpActive: pinned ? undefined : this.hooks.helpActive,
        recovery: {
          activeRepairId: activeRepair?.repairId,
          claimId: recoveryClaimId,
          ...(recoveryClaimId === undefined ? {} : { previousRunId: record.runId }),
          originalJob,
          runKey: record.runKey,
          startJob: recoveredJob,
          identities: record.identities,
          fixLoopCycle: record.fixLoopCycle,
          ...(recoveries > 0 ? { recoveries } : {}),
          ...(adoptDefinition ? { adoptDefinition } : {}),
          ...(editPolicy ? { editPolicy } : {}),
          // The last revision this run executed under; a legacy record without one skips the check.
          approvedRevision: record.configuration?.revision,
          requireCodeMode: record.configuration?.requireCodeMode,
          selectionWarnings: record.selectionWarnings,
          ...(saved === undefined ? {} : { definition: saved }),
          ...(record.wait === undefined ? {} : { hydrate: record.wait }),
        },
      };
      return replay;
    });
  }

  #parseTerminalFix(fixContent: string, allowTerminalStop: boolean): { restartFrom?: string; terminal?: boolean } {
    if (!fixContent.startsWith(FIX_FRONTMATTER_DELIMITER)) {
      return {};
    }

    const endIndex = fixContent.indexOf(FIX_FRONTMATTER_DELIMITER, FIX_FRONTMATTER_DELIMITER.length);
    if (endIndex < 0) {
      return {};
    }

    const frontmatter = fixContent.slice(FIX_FRONTMATTER_DELIMITER.length, endIndex);
    let restartFrom: string | undefined;
    let terminalRequested = false;
    for (const line of frontmatter.split('\n')) {
      const separatorIndex = line.indexOf(':');
      if (separatorIndex < 0) {
        continue;
      }
      const key = line.slice(0, separatorIndex).trim().toLowerCase();
      const value = line.slice(separatorIndex + 1).trim();
      if (key === FIX_STATUS_KEY && value.toLowerCase() === FIX_TERMINAL_TARGET) {
        terminalRequested = true;
      }
      if (key === FIX_RESTART_FROM_KEY) {
        if (value.toLowerCase() === FIX_TERMINAL_TARGET) {
          terminalRequested = true;
          continue;
        }
        restartFrom = value || undefined;
      }
    }

    return terminalRequested && allowTerminalStop ? { terminal: true } : { restartFrom };
  }
}

export const RecoverWorkflowLayer = (hooks: RecoverWorkflowHooks = {}, invocation?: WorkflowInvocation) =>
  Layer.effect(
    RecoverWorkflow,
    Effect.gen(function* () {
      return new RecoverWorkflowService(
        yield* WorkflowRuntimeEnv,
        yield* WorkflowRegistry,
        yield* RunWorkflow,
        yield* WorkflowParser,
        yield* WorkflowRepair,
        hooks,
        yield* WorkflowNativeTerminalTag,
        invocation,
      );
    }),
  );
