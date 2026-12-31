import { getOrThrow, withAbortSignal } from '@agimon-ai/po-core/platform';
import {
  PoWorkflowDefinitionRefSchema,
  PoWorkflowIdentityDiscoverySchema,
  PoWorkflowIdentityRequirementsSchema,
  type PoWorkflowAllocation,
  type PoWorkflowDefinitionRef,
  type PoWorkflowRequirementsReport,
} from '@agimon-ai/po-core/workflow';
import { Schema as S } from 'effect';
import { Effect, Semaphore } from 'effect';
import { Check } from 'typebox/value';

import { MAX_UNATTENDED_RECOVERIES, STOPPED_WHILE_WAITING } from '../../constants/workflow';
import { WorkflowAuthorizationError } from '../../dataTypes/WorkflowAuthorizationError';
import { workflowBoundaryFailure, WorkflowRefusal } from '../../dataTypes/workflowBoundaryFailure';
import { WorkflowConfigurationError } from '../../dataTypes/WorkflowConfigurationError';
import { WorkflowExecutionError } from '../../dataTypes/WorkflowExecutionError';
import { WorkflowRecoveryError } from '../../dataTypes/WorkflowRecoveryError';
import { PO_RUN_CONFIG_KEYS, RENAMED_RUN_CONFIG_KEYS } from '../../schemas/runConfig';
import type { Workflow, WorkflowRunRecord, WorkflowRunWait } from '../../schemas/workflowEngine';
import {
  ListWorkflowsInputSchema,
  WorkflowValidateInputSchema,
  WorkflowRequirementsInputSchema,
  RunWorkflowInputSchema,
  workflowRunToolInputSchema,
  WorkflowAbandonSchema,
  WorkflowRunSelectorSchema,
  WorkflowFailedFilterSchema,
  WorkflowInspectDefinitionSchema,
  WorkflowDeleteDefinitionSchema,
  WorkflowRunListFilterSchema,
  WorkflowRecoverSchema,
  WorkflowInspectRunSchema,
  WorkflowInspectStepSchema,
  WorkflowRepairRunSchema,
  WorkflowHelpRepairSchema,
  WorkflowPauseInputSchema,
  WorkflowResumeInputSchema,
  WorkflowStopInputSchema,
  WorkflowSteerInputSchema,
} from '../../schemas/workflowTools';
import {
  STEP_PANE_REF_KIND,
  STEP_SESSION_REF_KIND,
  type WorkflowRunView,
  type WorkflowWaitingEntryView,
} from '../../types/webWorkflows';
import type { WorkflowArtifactVersionView } from '../../types/webWorkflowTerminal';
import {
  admitWorkflowAllocation,
  assertWorkflowAllocationExecution,
  workflowDefinitionRevision,
  workflowIdentityRequirements,
} from '../jobIdentity';
import { workflowRunOwner } from '../piToolBridge';
import { releaseWait, waitDecided } from '../runResume';
import type { StepApprovals } from '../stepExecutor/type';
import {
  captureStepPaneScreen,
  createStepPaneTerminalDependencies,
  resolveRunningAgentStep,
  resolveStepProgress,
  stepRefsFrom,
} from '../stepPaneTerminal';
import { secretRedactor } from '../StepRunnerService';
import { formatArtifactVersion, readRunArtifacts, workflowOutputVisible } from '../workflowArtifacts';
import { WorkflowContentService } from '../workflowContent';
import { listWorkflows } from '../workflowDiscovery';
import { diagnoseWorkflow } from '../WorkflowDoctorService';
import { join, resolve } from '../workflowHost/path';
import { inspectWorkflowDefinition } from '../workflowInspection';
import { runWorkflowBoundary } from '../workflowInvocation';
import { workflowDefinitionRef } from '../workflowLibrary';
import { WorkflowParserService } from '../WorkflowParserService';
import { runBelongsToSession, runLaunchedBySession, type ParsedWorkflowRun } from '../workflowRuns';
import { createUnmountedWorkflowInvocation, workflowPromise, workflowSha256 } from '../workflowRuntime';
import { readWorkflowChildStatus } from './childStatus';
import type { WorkflowOperationsOptions, WorkflowRecoveryEvidence, WorkflowStepInspection } from './type';

const EVIDENCE_TAIL_BYTES = 64 * 1024;
const DEFAULT_STEP_MESSAGE_LIMIT = 20;
const IDENTITY_OR_SECRET_BOUND_REASON = 'identity_or_secret_bound_run';
const OWNED_BY_ANOTHER_SESSION_REASON = 'owned_by_another_session';
const STEER_GUIDANCE_PREFIX = '[Guidance from owner agent (Help mode)] ';
const CONTROL_ACTION_EVENT = 'po_workflow.control_action';
const RECOVER_ACTION_EVENT = 'po_workflow.recover_action';
const STEER_ACTION_EVENT = 'po_workflow.steer_action';
const WORKFLOW_ACTIVITY_INACTIVE = 'Workflow activity is not active.';
const RECOVERY_GENERATION_CHANGED =
  'This workflow attempt changed. Inspect the current run and request recovery again. Nothing ran.';
const RECOVERY_NEEDS_APPROVAL = "This attempt now needs the person's approval. Request recovery again. Nothing ran.";

/** A workflow outside the repository and every stored set has no definition the session can name or admit. */
function outsideSourcesMessage(library: readonly { directory: string }[] | undefined): string {
  const sets = (library ?? []).map((entry) => `${entry.directory}/`);
  return sets.length === 0
    ? 'The workflow must live in this session repository.'
    : `The workflow must live in this session repository or a stored set: ${sets.join(', ')}. Move it there, for example with workflowAdmin.scaffold and a source in Help mode.`;
}
/** Env values that set the fix-loop budget; only Help mode may change them through a repair. */
const FIX_LOOP_BUDGET_ENV = ['FIX_LOOP_MAX_CYCLES', 'WORKFLOW_FIX_LOOP_DISABLED'];

/**
 * Whether a run is bound to an admitted identity, allocation, profile, or secret file.
 * Shared across step observation (messages and CLI screens) and live step steering.
 */
export function isIdentityOrSecretBoundRun(
  record: Pick<WorkflowRunRecord, 'admission' | 'allocation' | 'identities' | 'profile' | 'secretFile'>,
): boolean {
  return (
    record.admission !== undefined ||
    record.allocation !== undefined ||
    (record.identities !== undefined && Object.keys(record.identities).length > 0) ||
    record.profile !== undefined ||
    record.secretFile !== undefined
  );
}

function tailBytesOf(text: string, limit: number): string {
  const bytes = new TextEncoder().encode(text);
  return bytes.byteLength <= limit ? text : new TextDecoder().decode(bytes.subarray(-limit));
}

function capMessagesToBytes(
  messages: readonly Record<string, unknown>[],
  maxBytes: number,
): readonly Record<string, unknown>[] {
  const encoder = new TextEncoder();
  const kept: Record<string, unknown>[] = [];
  let used = 0;
  for (const message of messages) {
    const serialized = JSON.stringify(message);
    const size = encoder.encode(serialized).byteLength;
    if (used + size > maxBytes) {
      if (kept.length === 0) {
        kept.push({ truncated: true, preview: tailBytesOf(serialized, maxBytes) });
      }
      break;
    }
    kept.push(message);
    used += size;
  }
  return kept;
}

function releasedMessageReason(stage: WorkflowRunRecord['stage']): string {
  return stage === 'error'
    ? 'Step session is released; inspect durable artifacts, criteria ledger, or call workflow.recoveryEvidence.'
    : 'Step session is released; inspect durable artifacts and criteria ledger.';
}

async function readWaitingEntries(
  entries: readonly { stepName: string; sessionId: string; approvalIds: readonly string[] }[] | undefined,
  approvals: StepApprovals | undefined,
): Promise<WorkflowWaitingEntryView[] | undefined> {
  if (!entries || entries.length === 0) return undefined;
  const titles = new Map<string, string>();
  if (approvals !== undefined) {
    const sessionIds = [...new Set(entries.map((entry) => entry.sessionId))];
    await Promise.all(
      sessionIds.map(async (sessionId) => {
        // Best-effort title lookup: an unreadable session contributes no titles, and the approval IDs
        // recorded on the run are still returned.
        const pending = await approvals.unsettled(sessionId).catch(() => []);
        for (const approval of pending) {
          if (approval.description?.title) titles.set(approval.id, approval.description.title);
        }
      }),
    );
  }
  const flattened: WorkflowWaitingEntryView[] = [];
  for (const entry of entries) {
    for (const approvalId of entry.approvalIds) {
      const title = titles.get(approvalId);
      flattened.push({ stepName: entry.stepName, approvalId, ...(title ? { title } : {}) });
    }
  }
  return flattened.length > 0 ? flattened : undefined;
}

/**
 * Whether a replacement run.json lowers or removes the spent fix cycles or recoveries, or changes the fix-loop env.
 */
export function changesBudget(
  current: Pick<WorkflowRunRecord, 'fixLoopCycle' | 'recoveries' | 'env'> | undefined,
  next: Record<string, unknown>,
): boolean {
  if (!current) return false;
  const spent = typeof next.fixLoopCycle === 'number' ? next.fixLoopCycle : 0;
  if (spent < (current.fixLoopCycle ?? 0)) return true;
  const recovered = typeof next.recoveries === 'number' ? next.recoveries : 0;
  if (recovered < (current.recoveries ?? 0)) return true;
  const env = (typeof next.env === 'object' && next.env !== null ? next.env : {}) as Record<string, unknown>;
  return FIX_LOOP_BUDGET_ENV.some((key) => env[key] !== current.env?.[key]);
}
/** The tools and code mode use the same validation, ownership checks and session mutation queue. */
export function createWorkflowOperations(options: WorkflowOperationsOptions) {
  const mutations = Semaphore.makeUnsafe(1);
  const invocation = options.runtime.invocation ?? createUnmountedWorkflowInvocation();
  const check = (action: string, signal?: AbortSignal): void => {
    signal?.throwIfAborted();
    options.assertAvailable();
    if (options.dispatcher && !['list', 'requirements', 'validate', 'inspectDefinition', 'launch'].includes(action))
      throw new WorkflowAuthorizationError({
        message:
          'Dispatcher sessions can only list, discover requirements, validate, inspect definitions or launch workflows; inspect or control the run in its owner session.',
      });
  };
  const perform = <T>(
    action: string,
    mutate: boolean,
    signal: AbortSignal | undefined,
    work: () => Promise<T>,
  ): Promise<T> => {
    check(action, signal);
    const execute = Effect.gen(function* () {
      yield* Effect.try({ try: () => check(action, signal), catch: workflowBoundaryFailure });
      yield* workflowPromise(() => options.waitForReadiness(signal));
      yield* Effect.try({ try: () => check(action, signal), catch: workflowBoundaryFailure });
      const result = yield* workflowPromise(work);
      yield* Effect.try({ try: () => check(action, signal), catch: workflowBoundaryFailure });
      return result;
    });
    return runWorkflowBoundary(
      invocation,
      `operations.${action}`,
      mutate ? mutations.withPermits(1)(execute) : execute,
      signal === undefined ? undefined : { signal },
    );
  };
  const decided = async (wait: WorkflowRunWait): Promise<boolean> => {
    const approvals = options.approvals?.();
    return approvals === undefined || (await waitDecided(approvals, wait, options.runtime));
  };
  const selectedRun = async (input: typeof WorkflowRunSelectorSchema.Type): Promise<ParsedWorkflowRun> => {
    const runs = (await options.snapshot()).filter(
      (run) =>
        (runBelongsToSession(run, options.sessionId) || runLaunchedBySession(run, options.sessionId)) &&
        run.view.runKey === input.runKey &&
        (input.workspace === undefined || run.view.workspace === input.workspace),
    );
    if (runs.length !== 1)
      throw new WorkflowRefusal({
        message:
          runs.length === 0
            ? 'No matching workflow run was found in this session. This is a lookup failure, not evidence that the workflow failed. Use the exact runKey and separate workspace from its launch result, not Agiflow job identifiers.'
            : 'Specify the workspace for this run key.',
      });
    const run = runs[0]!;
    return run.view.stage === 'running' && run.view.stale
      ? {
          ...run,
          view: {
            ...run.view,
            stage: 'error',
            outcome: 'interrupted',
            errorMessage: run.view.staleReason ?? 'Workflow process is no longer running.',
          },
        }
      : run;
  };
  const failedRun = async (input: typeof WorkflowRunSelectorSchema.Type) => {
    const registries = await options.registries();
    const matches = (
      await Promise.all(
        [...registries].map(async ([registry, home]) =>
          (await registry.listRuns(input.workspace))
            .filter((record) => record.runKey === input.runKey && record.stage === 'error')
            .map((record) => ({ record, registry, home })),
        ),
      )
    ).flat();
    if (matches.length > 1)
      throw new WorkflowRefusal({ message: 'Run key exists in more than one workspace; retry with its workspace.' });
    if (!matches[0])
      throw new WorkflowRefusal({
        message: 'No failed workflow run matches this key; do not recover a running or completed workflow.',
      });
    return matches[0];
  };
  /** Read-only lookup for recovery: includes stale running runs whose process is gone without mutating disk. */
  const recoverableRun = async (input: typeof WorkflowRunSelectorSchema.Type) => {
    const registries = await options.registries();
    const matches = (
      await Promise.all(
        [...registries].map(async ([registry, home]) =>
          (await registry.listRuns(input.workspace))
            .filter(
              (record) =>
                record.runKey === input.runKey &&
                (record.stage === 'error' || (record.stage === 'running' && record.stale === true)),
            )
            .map((record) => ({ record, registry, home })),
        ),
      )
    ).flat();
    if (matches.length > 1)
      throw new WorkflowRefusal({ message: 'Run key exists in more than one workspace; retry with its workspace.' });
    if (!matches[0])
      throw new WorkflowRefusal({
        message: 'No failed workflow run matches this key; do not recover a running or completed workflow.',
      });
    return matches[0];
  };
  /** Refuses a recovery that cannot run, before any approval card and again before it runs. */
  const assertRecoverable = async (
    record: WorkflowRunRecord,
    dryRun: boolean,
    home?: string,
    restartFrom?: string,
  ): Promise<void> => {
    if (record.admission?.settlement?.outcome === 'abandoned')
      throw new WorkflowRecoveryError({ message: `Run ${record.runKey} was abandoned and cannot be recovered.` });
    if (restartFrom !== undefined) {
      if (options.runtime.workflowHost.durable?.registerLaunchAuthority !== undefined)
        throw new WorkflowRecoveryError({
          message: 'Rewinding a failed run with restartFrom is not supported on pinned durable hosts.',
        });
      if (record.wait !== undefined)
        throw new WorkflowRecoveryError({
          message: `Run ${record.runKey} is parked on approval and cannot be rewound with restartFrom.`,
        });
      if (record.activeRepairId !== undefined)
        throw new WorkflowRecoveryError({
          message: `Run ${record.runKey} has an active repair and cannot be rewound with restartFrom.`,
        });
      const parser = new WorkflowParserService(options.runtime);
      const saved = record.configuration?.workflow as Workflow | undefined;
      const workflow = saved ?? (await parser.parseWorkflowFile(record.workflowPath));
      const jobOrder = parser.resolveJobOrder(workflow.jobs, null);
      if (!jobOrder.includes(restartFrom)) {
        throw new WorkflowRefusal({
          message: `Job "${restartFrom}" is not in workflow "${record.displayName}". Available jobs: ${jobOrder.join(', ')}.`,
        });
      }
    }
    if (record.wait !== undefined && !dryRun && !(await decided(record.wait)))
      throw new WorkflowRecoveryError({
        message: `Run ${record.runKey} waits for the person's approval at ${record.wait.entries.map((entry) => `"${entry.stepName}"`).join(', ')}. It can resume once they decide.`,
      });
    const owner = workflowRunOwner(record);
    const envOwner = record.env?.PO_SESSION_ID;
    for (const candidate of [owner, envOwner]) {
      if (candidate !== undefined && candidate !== options.sessionId && options.isLiveOwner(candidate))
        throw new WorkflowAuthorizationError({
          message: `Run ${record.runKey} belongs to live workflow session ${candidate}; recover it there.`,
        });
    }
    if (record.stage === 'running' && record.stale === true) {
      if (home !== undefined && options.holdsRun(home, { runKey: record.runKey, workspace: record.workspace }))
        throw new WorkflowRecoveryError({
          message: `Run ${record.runKey} is still executing in this server; wait for it to finish.`,
        });
      if (record.admission !== undefined && owner !== options.sessionId)
        throw new WorkflowAuthorizationError({
          message: 'Managed workflow recovery must run in its original owner session.',
        });
    }
  };
  const runStates = async (input: typeof WorkflowInspectRunSchema.Type) => {
    const registries = await options.registries();
    return (
      await Promise.all(
        [...registries].map(async ([registry, home]) =>
          (await registry.inspectRunState(input.workspace, input.runKey)).map((state) => ({
            ...state,
            registry,
            home,
          })),
        ),
      )
    ).flat();
  };
  const statusOf = async (selected: ParsedWorkflowRun): Promise<WorkflowRunView> => {
    const store = options.runtime.workflowStore?.();
    const runId = selected.view.runId;
    const waitingEntries = await readWaitingEntries(selected.waitEntries, options.approvals?.());
    // Without the run's store, child coverage is unknown, not a measured empty set.
    const childStatus = store && runId ? await readWorkflowChildStatus(store, runId) : undefined;
    return {
      ...selected.view,
      ...(waitingEntries === undefined ? {} : { waitingEntries }),
      ...(childStatus === undefined ? {} : childStatus),
    };
  };
  const emitAction = (
    event: string,
    action: string,
    outcome: 'ok' | 'error',
    target: { runId?: string; runKey?: string; workspace?: string },
  ): void => {
    options.recordEvent?.(event, {
      action,
      outcome,
      ...(target.runId ? { 'workflow.run.id': target.runId } : {}),
      ...(target.runKey ? { 'workflow.run.key': target.runKey } : {}),
      ...(target.workspace ? { 'workflow.workspace': target.workspace } : {}),
    });
  };
  const liveSteerTarget = async (input: typeof WorkflowSteerInputSchema.Type, selected: ParsedWorkflowRun) => {
    if (!runBelongsToSession(selected, options.sessionId))
      throw new WorkflowAuthorizationError({
        message: `This run belongs to workflow session ${selected.view.ownerSessionId ?? 'unknown'}; steer it there.`,
      });
    if (selected.view.stage !== 'running')
      throw new WorkflowRefusal({ message: 'Only a running workflow can be steered.' });
    const home = selected.registryHome ?? options.ownHome;
    const registry = [...(await options.registries())].find(([, location]) => location === home)?.[0];
    if (!registry) throw new WorkflowExecutionError({ message: WORKFLOW_ACTIVITY_INACTIVE });
    const record = await registry.readRunByKey(selected.view.workspace, 'running', selected.view.runKey);
    if (record.runId === undefined || record.runId !== input.expectedRunId)
      throw new WorkflowRecoveryError({
        message: `Workflow run ownership changed: ${record.workspace}/${record.runKey}`,
      });
    if (isIdentityOrSecretBoundRun(record))
      throw new WorkflowAuthorizationError({
        message: 'Steering is not permitted on identity- or secret-bound workflow runs.',
      });
    const refs = stepRefsFrom(await registry.readProgress(record.runId));
    const target = resolveRunningAgentStep(refs, input.step);
    if (target === undefined) throw new WorkflowRefusal({ message: 'The running step is not an agent session.' });
    if (input.expectedStepSessionId !== undefined && input.expectedStepSessionId !== target.id)
      throw new WorkflowRefusal({ message: 'The running step session changed. Request steering again.' });
    return { record, target };
  };
  type ControlContext = { approvedCall?: boolean; source: 'namespace' | 'direct-tool' | 'mounted-admission' };
  const runAction = (parameters: unknown, signal?: AbortSignal, controlContext?: ControlContext) => {
    const input = S.decodeUnknownSync(workflowRunToolInputSchema)(parameters);
    return perform(input.action, input.action !== 'status', signal, async () => {
      const selected = await selectedRun(input);
      check(input.action, signal);
      if (input.action === 'status') return statusOf(selected);
      const isOwner = runBelongsToSession(selected, options.sessionId);
      const isLauncher = runLaunchedBySession(selected, options.sessionId);
      const home = selected.registryHome ?? options.ownHome;
      const actionTarget = {
        runId: selected.view.runId ?? input.expectedRunId,
        runKey: selected.view.runKey,
        workspace: selected.view.workspace,
      };
      if (input.action === 'steer') {
        try {
          if (controlContext?.source === 'mounted-admission')
            throw new WorkflowAuthorizationError({ message: 'Remote steering is not permitted.' });
          const { record, target } = await liveSteerTarget(input, selected);
          check(input.action, signal);
          const help = options.isHelpActive?.();
          if (!help && (controlContext?.approvedCall !== true || input.expectedStepSessionId === undefined))
            throw new WorkflowAuthorizationError({
              message: 'Help mode is not active. Steering requires human approval.',
            });
          const prefix = help ? STEER_GUIDANCE_PREFIX : '[Guidance from owner assistant (approved)] ';
          if (!options.steerStepSession)
            throw new WorkflowExecutionError({ message: 'Steering is unavailable in this host.' });
          await options.steerStepSession(target.id, `${prefix}${input.message}`);
          emitAction(STEER_ACTION_EVENT, 'steer', 'ok', {
            runId: record.runId,
            runKey: record.runKey,
            workspace: record.workspace,
          });
          return {
            delivered: true as const,
            runId: record.runId,
            stepSessionId: target.id,
            ...(target.label === undefined ? {} : { step: target.label }),
          };
        } catch (error) {
          emitAction(STEER_ACTION_EVENT, 'steer', 'error', actionTarget);
          throw error;
        }
      }
      try {
        if (!isOwner && !(input.action === 'stop' && isLauncher))
          throw new WorkflowAuthorizationError({
            message: `This run belongs to workflow session ${selected.view.ownerSessionId ?? 'unknown'}; ${isLauncher ? 'pause or resume' : 'pause, resume or stop'} it there.`,
          });
        let result: unknown;
        if (input.action === 'stop' && selected.waiting) {
          const registry = [...(await options.registries())].find(([, location]) => location === home)?.[0];
          if (!registry) throw new WorkflowExecutionError({ message: WORKFLOW_ACTIVITY_INACTIVE });
          const record = await registry.readRunByKey(selected.view.workspace, 'error', selected.view.runKey);
          if (record.runId === undefined || record.runId !== input.expectedRunId)
            throw new WorkflowRecoveryError({
              message: `Workflow run ownership changed: ${record.workspace}/${record.runKey}`,
            });
          await releaseWait(registry, record, options.approvals?.(), STOPPED_WHILE_WAITING);
          result = {
            reason: input.reason?.trim() || undefined,
            requestedAt: new Date().toISOString(),
            runId: record.runId,
            schemaVersion: 1 as const,
          };
        } else if (input.action === 'stop' && selected.view.stale) {
          const target = { workspace: selected.view.workspace, runKey: selected.view.runKey };
          if (options.holdsRun(home, target))
            throw new WorkflowRecoveryError({
              message: `Run ${input.runKey} is still held by this server; wait for its launcher to finish.`,
            });
          const registry = [...(await options.registries())].find(([, location]) => location === home)?.[0];
          if (!registry) throw new WorkflowExecutionError({ message: WORKFLOW_ACTIVITY_INACTIVE });
          if (isOwner) {
            result = await registry.requestStaleStop(
              target.workspace,
              target.runKey,
              input.reason,
              input.expectedRunId,
              options.sessionId,
            );
          } else {
            const owner = selected.view.ownerSessionId;
            if (owner !== undefined && options.isLiveOwner(owner))
              throw new WorkflowAuthorizationError({
                message: `Run ${input.runKey} belongs to live workflow session ${owner}; stop it there.`,
              });
            result = await registry.requestLauncherStaleStop(
              target.workspace,
              target.runKey,
              input.reason,
              input.expectedRunId,
              options.sessionId,
            );
          }
        } else if (input.action === 'stop' && !isOwner) {
          const registry = [...(await options.registries())].find(([, location]) => location === home)?.[0];
          if (!registry) throw new WorkflowExecutionError({ message: WORKFLOW_ACTIVITY_INACTIVE });
          result = await registry.requestStop(
            selected.view.workspace,
            selected.view.runKey,
            input.reason,
            input.expectedRunId,
          );
        } else {
          const control = options.controls.get(home);
          if (!control) throw new WorkflowExecutionError({ message: WORKFLOW_ACTIVITY_INACTIVE });
          if (input.action === 'pause')
            result = await control.pause(input.runKey, input.expectedRunId, input.workspace, input.reason);
          else if (input.action === 'resume')
            result = await control.resume(input.runKey, input.expectedRunId, input.workspace);
          else if (input.action === 'stop')
            result = await control.stop(input.runKey, input.expectedRunId, input.workspace, input.reason);
          else {
            const exhaustive: never = input;
            throw new WorkflowExecutionError({ message: `Unsupported workflow run action: ${String(exhaustive)}` });
          }
        }
        emitAction(CONTROL_ACTION_EVENT, input.action, 'ok', actionTarget);
        return result;
      } catch (error) {
        emitAction(CONTROL_ACTION_EVENT, input.action, 'error', actionTarget);
        throw error;
      }
    });
  };
  const prepareValidation = (
    parameters: unknown,
    cwd: string,
    signal?: AbortSignal,
    expected?: PoWorkflowAllocation,
    sourceDefinition?: PoWorkflowDefinitionRef,
    recoveryDefinition?: Workflow,
  ) => {
    const input = S.decodeUnknownSync(WorkflowValidateInputSchema)(parameters);
    return perform('validate', false, signal, async () => {
      const workflowPath = resolve(cwd, input.workflowPath);
      // A legacy runner-applied snapshot can differ from the definition pinned by the allocation.
      const savedDefinition =
        recoveryDefinition &&
        (!expected || workflowDefinitionRevision(recoveryDefinition) === expected.requirements.revision)
          ? recoveryDefinition
          : undefined;
      const report = await diagnoseWorkflow(
        workflowPath,
        {
          runtime: options.runtime,
          runConfigKeys: PO_RUN_CONFIG_KEYS,
          renamedRunConfigKeys: RENAMED_RUN_CONFIG_KEYS,
          bindings: { ...input, workflowPath },
          signal,
        },
        savedDefinition,
      );
      const diagnostics = [...report.diagnostics];
      let allocation: PoWorkflowAllocation | undefined;
      if (!diagnostics.some((diagnostic) => diagnostic.level === 'error')) {
        try {
          const parser = new WorkflowParserService(options.runtime);
          const workflow = savedDefinition ?? (await parser.parseWorkflowFile(workflowPath));
          const definition =
            sourceDefinition ??
            workflowDefinitionRef(
              workflowPath,
              options.repoRoot ?? options.runtime.cwd,
              options.runtime.library,
              options.runtime.path,
            );
          const jobs = parser.resolveJobOrder(workflow.jobs, input.job ?? null);
          const requirements = workflowIdentityRequirements(workflow, definition, jobs);
          // Allocation records the definition, so the session must be able to name it.
          if (!Check(PoWorkflowDefinitionRefSchema, definition))
            throw new WorkflowAuthorizationError({ message: outsideSourcesMessage(options.runtime.library) });
          if (requirements.roles.length && input.profile !== undefined)
            throw new WorkflowRefusal({
              message: 'A launch profile cannot override explicit workflow role assignments.',
            });
          if (requirements.roles.length)
            assertWorkflowAllocationExecution(
              { ...workflow, jobs: Object.fromEntries(jobs.map((job) => [job, workflow.jobs[job]!])) },
              { command: input.command, runner: input.runner },
            );
          allocation = await admitWorkflowAllocation({
            requirements,
            assignments: input.assignments,
            workspaceId: options.workspaceId,
            resolver: options.resolveIdentity,
            expected,
          });
        } catch (error) {
          diagnostics.push({
            level: 'error',
            code: 'workflow-allocation',
            location: 'assignments',
            message: error instanceof Error ? error.message : 'Workflow allocation admission is unavailable.',
          });
        }
      }
      const values = [
        ...Object.values(options.runtime.baseEnvironment),
        ...Object.values(input.env ?? {}),
        ...Object.values(input.inputs ?? {}),
      ]
        .filter((value): value is string => typeof value === 'string' && value.length > 0)
        .sort((a, b) => b.length - a.length);
      const redact = secretRedactor(values);
      const safeDiagnostics = diagnostics.map((diagnostic) => ({ ...diagnostic, message: redact(diagnostic.message) }));
      return {
        report: {
          ...report,
          diagnostics: safeDiagnostics,
          valid: !safeDiagnostics.some((diagnostic) => diagnostic.level === 'error'),
          deferred: report.deferred ?? [],
        },
        allocation,
      };
    });
  };
  /** The one stage directory a repair targets, after the ownership, held-run and live-process checks. */
  const repairTarget = async (
    action: string,
    input: { runKey: string; workspace: string; stage: string },
    force: boolean | undefined,
    signal: AbortSignal | undefined,
  ) => {
    const matches = (await runStates(input)).filter((state) => state.stage === input.stage);
    if (matches.length > 1)
      throw new WorkflowRecoveryError({
        message: 'Run exists under more than one workflow home; repair is ambiguous.',
      });
    const target = matches[0];
    if (!target)
      throw new WorkflowRefusal({ message: `No ${input.stage} directory exists for this run; inspect it again.` });
    check(action, signal);
    const owner = target.record ? workflowRunOwner(target.record) : undefined;
    if (owner !== undefined && owner !== options.sessionId && options.isLiveOwner(owner))
      throw new WorkflowAuthorizationError({
        message: `Run ${input.runKey} belongs to live workflow session ${owner}; repair it there.`,
      });
    const held = {
      runKey: target.record?.runKey ?? input.runKey,
      workspace: target.record?.workspace ?? input.workspace,
    };
    // Not even force: the executor would run on against the repaired state and repeat a step.
    if (options.holdsRun(target.home, held))
      throw new WorkflowRecoveryError({
        message: `Run ${input.runKey} is still executing in this server; stop it and wait for it to end first.`,
      });
    // ponytail: a live pid not held here may be another process or merely hung; force is the person's call.
    if (input.stage === 'running' && target.pidAlive && !force)
      throw new WorkflowRecoveryError({
        message: `Run ${input.runKey} still has a live process (${target.record?.pid}); stop it first, or repair with force once the person confirms it is hung.`,
      });
    return target;
  };
  return {
    /** Trusted preparation retains provider evidence; ordinary validation never returns bindings. */
    prepareValidation,
    list(parameters: unknown = {}, cwd: string, signal?: AbortSignal) {
      const input = S.decodeUnknownSync(ListWorkflowsInputSchema)(parameters);
      return perform('list', false, signal, () =>
        listWorkflows(options.runtime, resolve(cwd, input.directory ?? '.'), {
          ...input,
          page: input.page ?? 1,
          pageSize: input.pageSize ?? 20,
          ...(input.directory === undefined ? { library: options.runtime.library } : {}),
        }),
      );
    },
    /** Read and hash a stored definition before asking the person to delete it. */
    deleteDefinitionTarget(parameters: unknown, signal?: AbortSignal) {
      const input = S.decodeUnknownSync(WorkflowDeleteDefinitionSchema)(parameters);
      return perform('deleteDefinitionTarget', false, signal, async () => {
        const { runtime } = options;
        const set = runtime.library?.find(({ source }) => source === input.source);
        if (!set)
          throw new WorkflowRefusal({
            message: `Stored workflow set "${input.source}" is not available in this session.`,
          });
        const context = signal === undefined ? runtime.ioContext : withAbortSignal(signal, runtime.ioContext);
        const bytes = getOrThrow(await runtime.fs.readBinaryFile(join(set.directory, input.key), context));
        const sha256 = await workflowSha256(runtime, bytes);
        if (input.expectedSha256 !== undefined && input.expectedSha256 !== sha256)
          throw new WorkflowRefusal({
            message: `Stored workflow "${input.key}" changed since it was inspected; inspect it again.`,
          });
        return { source: input.source, key: input.key, sha256 };
      });
    },
    deleteDefinition(parameters: unknown, signal?: AbortSignal) {
      const input = S.decodeUnknownSync(WorkflowDeleteDefinitionSchema)(parameters);
      return perform('deleteDefinition', true, signal, async () => {
        const { runtime } = options;
        const set = runtime.library?.find(({ source }) => source === input.source);
        if (!set)
          throw new WorkflowRefusal({
            message: `Stored workflow set "${input.source}" is not available in this session.`,
          });
        const context = signal === undefined ? runtime.ioContext : withAbortSignal(signal, runtime.ioContext);
        const targetPath = join(set.directory, input.key);
        if (input.expectedSha256 !== undefined) {
          const bytes = getOrThrow(await runtime.fs.readBinaryFile(targetPath, context));
          const sha256 = await workflowSha256(runtime, bytes);
          // Digesting yields to other writers. Recheck the approved bytes before removing the file.
          const current = getOrThrow(await runtime.fs.readBinaryFile(targetPath, context));
          if (
            sha256 !== input.expectedSha256 ||
            current.length !== bytes.length ||
            current.some((byte, index) => byte !== bytes[index])
          )
            throw new WorkflowRefusal({
              message: `Stored workflow "${input.key}" changed since approval; inspect it again.`,
            });
        }
        getOrThrow(await runtime.fs.remove(targetPath, undefined, context));
        return { source: input.source, key: input.key, deleted: true as const };
      });
    },
    requirements(
      parameters: unknown,
      cwd: string,
      signal?: AbortSignal,
      /** Supplied only by the trusted source-relative admissions bridge, never tool input. */
      sourceDefinition?: PoWorkflowDefinitionRef,
    ): Promise<PoWorkflowRequirementsReport> {
      const input = S.decodeUnknownSync(WorkflowRequirementsInputSchema)(parameters);
      return perform('requirements', false, signal, async () => {
        const workflowPath = resolve(cwd, input.workflowPath);
        const definition = workflowDefinitionRef(
          workflowPath,
          options.repoRoot ?? options.runtime.cwd,
          options.runtime.library,
          options.runtime.path,
        );
        if (!Check(PoWorkflowDefinitionRefSchema, definition))
          throw new WorkflowAuthorizationError({ message: outsideSourcesMessage(options.runtime.library) });
        const parser = new WorkflowParserService(options.runtime);
        const workflow = await parser.parseWorkflowFile(workflowPath);
        const jobs = parser.resolveJobOrder(workflow.jobs, input.job ?? null);
        const requirements = workflowIdentityRequirements(workflow, sourceDefinition ?? definition, jobs);
        if (!Check(PoWorkflowIdentityRequirementsSchema, requirements))
          throw new WorkflowRefusal({
            message: 'Workflow identity requirements are invalid. Fix the role declarations.',
          });
        check('requirements', signal);
        if (!requirements.roles.length) return { requirements };
        const workspaceId = options.workspaceId;
        if (!workspaceId)
          throw new WorkflowAuthorizationError({
            message: 'Role-bound workflow discovery requires an admitted workspace.',
          });
        if (!options.discoverIdentity)
          throw new WorkflowExecutionError({
            message: 'The identity provider does not support explicit allocation discovery. Upgrade the provider.',
          });
        const identity = await options.discoverIdentity(structuredClone(requirements));
        check('requirements', signal);
        if (!Check(PoWorkflowIdentityDiscoverySchema, identity))
          throw new WorkflowExecutionError({
            message: 'The identity provider returned an invalid candidate projection.',
          });
        if (identity.scope.workspaceId !== workspaceId)
          throw new WorkflowAuthorizationError({
            message: 'The identity provider returned another workspace scope.',
          });
        return structuredClone({ requirements, identity });
      });
    },
    async validate(parameters: unknown, cwd: string, signal?: AbortSignal) {
      return (await prepareValidation(parameters, cwd, signal)).report;
    },
    launch(parameters: unknown, cwd: string, signal?: AbortSignal, repoRoot?: string) {
      const input = S.decodeUnknownSync(RunWorkflowInputSchema)(parameters);
      return perform('launch', true, signal, () =>
        options.launch({ ...input, workflowPath: resolve(cwd, input.workflowPath) }, cwd, repoRoot, {
          helpActive: options.isHelpActive,
        }),
      );
    },
    async status(parameters: unknown, signal?: AbortSignal): Promise<WorkflowRunView> {
      const input = S.decodeUnknownSync(WorkflowRunSelectorSchema)(parameters);
      return perform('status', false, signal, async () => statusOf(await selectedRun(input)));
    },
    runAction,
    pause: (parameters: unknown, signal?: AbortSignal) =>
      runAction({ ...S.decodeUnknownSync(WorkflowPauseInputSchema)(parameters), action: 'pause' }, signal),
    resume: (parameters: unknown, signal?: AbortSignal) =>
      runAction({ ...S.decodeUnknownSync(WorkflowResumeInputSchema)(parameters), action: 'resume' }, signal),
    stop: (parameters: unknown, signal?: AbortSignal) =>
      runAction({ ...S.decodeUnknownSync(WorkflowStopInputSchema)(parameters), action: 'stop' }, signal),
    async steerTarget(parameters: unknown) {
      const input = S.decodeUnknownSync(WorkflowSteerInputSchema)(parameters);
      const { reason } = input;
      if (reason === undefined)
        throw new WorkflowConfigurationError({
          message:
            'Steering needs approval, so pass reason: one or two sentences on what the step is doing wrong or missing.',
        });
      const { record, target } = await liveSteerTarget(input, await selectedRun(input));
      return {
        pinned: { ...input, reason, workspace: record.workspace, expectedStepSessionId: target.id },
        label: target.label,
      };
    },
    steer: (parameters: unknown, signal?: AbortSignal, controlContext?: ControlContext) =>
      runAction(
        { ...S.decodeUnknownSync(WorkflowSteerInputSchema)(parameters), action: 'steer' },
        signal,
        controlContext,
      ),
    listFailed(parameters: unknown = {}, signal?: AbortSignal) {
      const input = S.decodeUnknownSync(WorkflowFailedFilterSchema)(parameters);
      return perform('listFailed', false, signal, async () => {
        const registries = await options.registries();
        const records = (
          await Promise.all([...registries.keys()].map((registry) => registry.listRuns(input.workspace)))
        ).flat();
        return records
          .filter(
            (record) =>
              record.stage === 'error' &&
              (input.runKey === undefined || record.runKey === input.runKey) &&
              Object.entries(input.env ?? {}).every(
                ([key, value]) =>
                  record.env !== undefined && Object.hasOwn(record.env, key) && record.env[key] === value,
              ),
          )
          .map((record) => ({
            runKey: record.runKey,
            workspace: record.workspace,
            displayName: record.displayName,
            outcome: record.outcome,
            failedJob: record.failedJob,
            updatedAt: record.finishedAt ?? record.startedAt,
          }));
      });
    },
    /** Every run's summary, in any stage, from every registry home. */
    listRuns(parameters: unknown = {}, signal?: AbortSignal) {
      const input = S.decodeUnknownSync(WorkflowRunListFilterSchema)(parameters);
      return perform('listRuns', false, signal, async () => {
        const registries = await options.registries();
        const records = (
          await Promise.all([...registries.keys()].map((registry) => registry.listRuns(input.workspace)))
        ).flat();
        return records
          .filter(
            (record) =>
              (input.stage === undefined || record.stage === input.stage) &&
              (input.runKey === undefined || record.runKey === input.runKey),
          )
          .map((record) => ({
            runKey: record.runKey,
            workspace: record.workspace,
            displayName: record.displayName,
            stage: record.stage,
            ...(record.outcome === undefined ? {} : { outcome: record.outcome }),
            ...(record.failedJob === undefined ? {} : { failedJob: record.failedJob }),
            startedAt: record.startedAt,
            updatedAt: record.finishedAt ?? record.startedAt,
          }));
      });
    },
    /** A workflow or template definition, parsed without running it: the same function repository scripts call. */
    inspectDefinition(parameters: unknown, cwd: string, signal?: AbortSignal) {
      const input = S.decodeUnknownSync(WorkflowInspectDefinitionSchema)(parameters);
      return perform('inspectDefinition', false, signal, () =>
        inspectWorkflowDefinition(options.runtime, resolve(cwd, input.path), {
          ...(input.template === undefined ? {} : { template: input.template }),
          ...(input.job === undefined ? {} : { job: input.job }),
        }),
      );
    },
    recoveryEvidence(parameters: unknown, signal?: AbortSignal): Promise<WorkflowRecoveryEvidence> {
      const input = S.decodeUnknownSync(WorkflowRunSelectorSchema)(parameters);
      return perform('recoveryEvidence', false, signal, async () => {
        const { record, registry } = await recoverableRun(input);
        options.evidenceRequested({ runId: record.runId, runKey: record.runKey, workspace: record.workspace });
        const sections: WorkflowRecoveryEvidence['sections'] = [];
        for (const name of ['changelog.md', 'context.md']) {
          try {
            const bytes = getOrThrow(
              await options.runtime.fs.readBinaryFile(
                join(await registry.runDirectoryFor(record), name),
                options.runtime.ioContext,
              ),
            );
            sections.push({ name, text: new TextDecoder().decode(bytes.subarray(-EVIDENCE_TAIL_BYTES)) });
          } catch (error) {
            if (!(error instanceof Error && 'code' in error && (error.code === 'ENOENT' || error.code === 'not_found')))
              throw error;
          }
        }
        const progress = (await registry.readProgress(record.runId)).map((event) => JSON.stringify(event)).join('\n');
        if (progress) sections.push({ name: 'progress', text: progress.slice(-EVIDENCE_TAIL_BYTES) });
        return { runKey: record.runKey, workspace: record.workspace, record, sections };
      });
    },
    recover(parameters: unknown, signal?: AbortSignal) {
      const input = S.decodeUnknownSync(WorkflowRecoverSchema)(parameters);
      return perform('recover', true, signal, async () => {
        let telemetryTarget: { runId?: string; runKey?: string; workspace?: string } = {
          runId: input.expectedRunId,
          runKey: input.runKey,
          workspace: input.workspace,
        };
        try {
          const { record, registry, home } = await recoverableRun(input);
          telemetryTarget = {
            runId: record.runId ?? input.expectedRunId,
            runKey: record.runKey,
            workspace: record.workspace,
          };
          check('recover', signal);
          const dryRun = input.dryRun ?? record.dryRun;
          await assertRecoverable(record, dryRun, home, input.restartFrom);
          if (input.expectedRunId !== undefined && input.expectedRunId !== record.runId)
            throw new WorkflowRecoveryError({ message: RECOVERY_GENERATION_CHANGED });
          // The gate saw fewer recoveries than the run has now; only the person's approval names this attempt.
          const bound = record.runId !== undefined && input.expectedRunId === record.runId;
          if (
            !dryRun &&
            (input.restartFrom !== undefined || (record.recoveries ?? 0) >= MAX_UNATTENDED_RECOVERIES) &&
            !bound
          )
            throw new WorkflowRecoveryError({ message: RECOVERY_NEEDS_APPROVAL });
          let targetRecord = record;
          if (record.stage === 'running' && record.stale === true) {
            if (record.runId === undefined)
              throw new WorkflowRecoveryError({
                message: `Run ${record.runKey} has no generation identity to reconcile.`,
              });
            const reconciled = await registry.reconcileStaleRun(record, workflowRunOwner(record));
            if (reconciled.stage !== 'error' || reconciled.runId !== record.runId)
              throw new WorkflowRecoveryError({
                message: `Workflow process is not known to be dead or attempt changed for ${record.runKey}; inspect it again.`,
              });
            targetRecord = reconciled;
          }
          const previousOwner = targetRecord.admission === undefined ? workflowRunOwner(targetRecord) : undefined;
          // Always the attempt checked here, so a startup or coordinator replay in between is refused, not replayed.
          const result = await options.recover(
            home,
            {
              ...input,
              workspace: targetRecord.workspace,
              ...(targetRecord.runId ? { expectedRunId: targetRecord.runId } : {}),
            },
            { helpActive: options.isHelpActive },
          );
          emitAction(RECOVER_ACTION_EVENT, 'recover', 'ok', {
            runId: result.run?.runId ?? targetRecord.runId,
            runKey: targetRecord.runKey,
            workspace: targetRecord.workspace,
          });
          if (!dryRun && previousOwner !== undefined && previousOwner !== options.sessionId) {
            return {
              ...result,
              message: `${result.message} Ownership transferred from dead session ${previousOwner} to ${options.sessionId}.`,
            };
          }
          return result;
        } catch (error) {
          emitAction(RECOVER_ACTION_EVENT, 'recover', 'error', telemetryTarget);
          throw error;
        }
      });
    },
    /** The failed run a recovery would replay, and the recoveries already chosen for it, for the approval. */
    recoverTarget(parameters: unknown, signal?: AbortSignal) {
      const input = S.decodeUnknownSync(WorkflowRecoverSchema)(parameters);
      return perform('recoverTarget', false, signal, async () => {
        const { record, home } = await recoverableRun(input);
        const effectiveDryRun = input.dryRun ?? record.dryRun;
        // Refused here, the gate asks no one for a recovery that cannot run.
        await assertRecoverable(record, effectiveDryRun, home, input.restartFrom);
        if (input.expectedRunId !== undefined && input.expectedRunId !== record.runId)
          throw new WorkflowRecoveryError({ message: RECOVERY_GENERATION_CHANGED });
        const owner = workflowRunOwner(record);
        const previousOwnerSessionId =
          record.admission === undefined && owner !== undefined && owner !== options.sessionId ? owner : undefined;
        return {
          ...input,
          workspace: record.workspace,
          runId: record.runId,
          effectiveDryRun,
          effectiveRunner: input.runner ?? record.runner,
          job: record.failedJob ?? record.job,
          error: record.errorMessage ?? record.staleReason,
          recoveries: record.recoveries ?? 0,
          ...(previousOwnerSessionId !== undefined ? { previousOwnerSessionId } : {}),
        };
      });
    },
    /** Resolve the approval target through the same failed-run lookup used by abandon. */
    abandonTarget(parameters: unknown, signal?: AbortSignal) {
      const input = S.decodeUnknownSync(WorkflowAbandonSchema)(parameters);
      return perform('abandonTarget', false, signal, async () => {
        const { record } = await failedRun(input);
        const owner = workflowRunOwner(record);
        if (owner !== undefined && owner !== options.sessionId && options.isLiveOwner(owner))
          throw new WorkflowAuthorizationError({
            message: `Run ${record.runKey} belongs to live workflow session ${owner}; abandon it there.`,
          });
        if (input.expectedRunId !== undefined && input.expectedRunId !== record.runId)
          throw new WorkflowRecoveryError({ message: RECOVERY_GENERATION_CHANGED });
        return {
          runKey: record.runKey,
          workspace: record.workspace,
          runId: record.runId,
          job: record.failedJob ?? record.job,
          error: record.errorMessage ?? record.staleReason,
          lockHeld: Boolean(record.admission && record.admission.settlement?.delivered !== true),
        };
      });
    },
    /**
     * Gives up a failed run that holds a lock: its coordinator releases the lock and the run can never be
     * recovered. The only way to free a held lock without recovering, so a failed run never blocks its job.
     */
    abandon(parameters: unknown, signal?: AbortSignal) {
      const input = S.decodeUnknownSync(WorkflowAbandonSchema)(parameters);
      return perform('abandon', true, signal, async () => {
        const { record, registry } = await failedRun(input);
        check('abandon', signal);
        const owner = workflowRunOwner(record);
        if (owner !== undefined && owner !== options.sessionId && options.isLiveOwner(owner))
          throw new WorkflowAuthorizationError({
            message: `Run ${record.runKey} belongs to live workflow session ${owner}; abandon it there.`,
          });
        if (input.expectedRunId !== undefined && input.expectedRunId !== record.runId)
          throw new WorkflowRecoveryError({ message: RECOVERY_GENERATION_CHANGED });
        const run = registry.runRef(record);
        if (!run)
          throw new WorkflowRecoveryError({
            message: `Run ${record.runKey} has no generation identity to abandon.`,
          });
        await options.abandon(registry, run);
        await releaseWait(registry, record, options.approvals?.());
        const current = await registry.readRunByKey(record.workspace, 'error', record.runKey);
        return {
          runKey: record.runKey,
          workspace: record.workspace,
          abandoned: true,
          // False means the launcher session's coordinator is not loaded yet; it is released once it is.
          lockReleased: current.admission?.settlement?.delivered === true,
        };
      });
    },
    /** Every stage directory of one run as it is on disk, including a run.json listing skips as invalid. */
    inspectRun(parameters: unknown, signal?: AbortSignal) {
      const input = S.decodeUnknownSync(WorkflowInspectRunSchema)(parameters);
      return perform('inspectRun', false, signal, async () => {
        const states = await runStates(input);
        const approvalQueue = options.approvals?.();
        return Promise.all(
          states.map(async ({ registry: _registry, ...state }) => {
            const waitingEntries = await readWaitingEntries(state.record?.wait?.entries, approvalQueue);
            return waitingEntries === undefined ? state : { ...state, waitingEntries };
          }),
        );
      });
    },
    /** Read-only step evidence: bounded live messages or CLI screen, sealed artifacts, and criteria ledger. */
    inspectStep(parameters: unknown, signal?: AbortSignal): Promise<WorkflowStepInspection> {
      const input = S.decodeUnknownSync(WorkflowInspectStepSchema)(parameters);
      return perform('inspectStep', false, signal, async () => {
        const selected = await selectedRun(input);
        const home = selected.registryHome ?? options.ownHome;
        const registry = [...(await options.registries())].find(([, location]) => location === home)?.[0];
        if (!registry) throw new WorkflowExecutionError({ message: WORKFLOW_ACTIVITY_INACTIVE });
        const record = await registry.readRunByKey(selected.view.workspace, selected.view.stage, selected.view.runKey);
        const events = record.runId ? await registry.readProgress(record.runId) : [];
        const resolved = resolveStepProgress(events, input.step);
        const ref = resolved?.ref;
        const step = resolved?.step ?? ref?.label ?? ref?.id;
        const byteCap = Math.min(input.tailBytes ?? EVIDENCE_TAIL_BYTES, EVIDENCE_TAIL_BYTES);
        const messageLimit = input.messageLimit ?? DEFAULT_STEP_MESSAGE_LIMIT;
        const restricted = isIdentityOrSecretBoundRun(record);

        let messagesState: WorkflowStepInspection['messagesState'] = 'not_agent_step';
        let messagesUnavailableReason: string | undefined;
        let messages: readonly Record<string, unknown>[] | undefined;
        let screenTail: string | undefined;
        let screenUnavailableReason: string | undefined;

        if (ref?.kind === STEP_SESSION_REF_KIND) {
          screenUnavailableReason = 'agent_session_step';
          if (restricted) {
            messagesState = 'restricted';
            messagesUnavailableReason = IDENTITY_OR_SECRET_BOUND_REASON;
          } else if (!runBelongsToSession(selected, options.sessionId)) {
            messagesState = 'other_owner';
            messagesUnavailableReason = OWNED_BY_ANOTHER_SESSION_REASON;
          } else if (!options.isLiveOwner(ref.id) || !options.readStepMessages) {
            messagesState = 'released';
            messagesUnavailableReason = options.readStepMessages
              ? releasedMessageReason(record.stage)
              : 'session_messages_unavailable';
          } else {
            try {
              const rawMessages = await options.readStepMessages(ref.id, messageLimit);
              messages = capMessagesToBytes(rawMessages, byteCap);
              messagesState = 'live';
            } catch {
              messagesState = 'released';
              messagesUnavailableReason = releasedMessageReason(record.stage);
            }
          }
        } else if (ref?.kind === STEP_PANE_REF_KIND) {
          if (restricted) {
            screenUnavailableReason = IDENTITY_OR_SECRET_BOUND_REASON;
          } else {
            const screen = options.readStepScreen
              ? await options.readStepScreen(record, ref, resolved?.running === true)
              : await captureStepPaneScreen(
                  createStepPaneTerminalDependencies(options.runtime, registry),
                  record,
                  ref,
                  resolved?.running === true,
                );
            if (screen !== undefined) {
              screenTail = tailBytesOf(screen, byteCap);
            } else {
              screenUnavailableReason = 'pane_log_unavailable';
            }
          }
        } else {
          screenUnavailableReason = 'no_step_terminal';
        }

        const store = options.runtime.workflowStore?.();
        const artifacts: { name: string; versions: readonly WorkflowArtifactVersionView[] }[] = [];
        try {
          const runDir = await registry.runDirectoryFor(record);
          const files = await readRunArtifacts(options.runtime, runDir, record);
          const allVersions =
            record.runId && store ? await new WorkflowContentService(options.runtime).history(record.runId) : [];
          const byPath = new Map<string, WorkflowArtifactVersionView[]>();
          for (const version of allVersions) {
            if (!workflowOutputVisible(version.path, 'file')) continue;
            const list = byPath.get(version.path) ?? [];
            list.push(formatArtifactVersion(version));
            byPath.set(version.path, list);
          }
          const seen = new Set<string>();
          for (const file of files) {
            seen.add(file.path);
            artifacts.push({ name: file.path, versions: byPath.get(file.path) ?? [] });
          }
          for (const [name, versions] of byPath) {
            if (!seen.has(name)) artifacts.push({ name, versions });
          }
        } catch (error) {
          if (!(error instanceof Error && 'code' in error && (error.code === 'ENOENT' || error.code === 'not_found')))
            throw error;
        }

        const ledger = store && record.runId ? await readWorkflowChildStatus(store, record.runId) : undefined;
        return {
          runKey: record.runKey,
          workspace: record.workspace,
          ...(step === undefined ? {} : { step }),
          ...(ref === undefined ? {} : { ref }),
          ...(screenTail === undefined ? {} : { screenTail }),
          ...(screenUnavailableReason === undefined ? {} : { screenUnavailableReason }),
          ...(messages === undefined ? {} : { messages }),
          messagesState,
          ...(messagesUnavailableReason === undefined ? {} : { messagesUnavailableReason }),
          artifacts,
          ...(ledger === undefined ? {} : { ledger }),
        };
      });
    },
    /** Applies a person-approved repair; the namespace gates it, this only re-checks what changed since. */
    repairRun(parameters: unknown, signal?: AbortSignal) {
      const { force, ...input } = S.decodeUnknownSync(WorkflowRepairRunSchema)(parameters);
      return perform('repairRun', true, signal, async () => {
        const target = await repairTarget('repairRun', input, force, signal);
        if (input.record && !options.isHelpActive?.() && changesBudget(target.record, input.record))
          throw new WorkflowAuthorizationError({ message: 'Lowering a workflow budget needs Help mode.' });
        return { ...(await target.registry.repairRunState(input)), home: target.home };
      });
    },
    /** Applies a human-approved budget repair against the inspected revision. */
    helpRepair(parameters: unknown, signal?: AbortSignal) {
      const input = S.decodeUnknownSync(WorkflowHelpRepairSchema)(parameters);
      return perform('helpRepair', true, signal, async () => {
        const target = await repairTarget('helpRepair', input, false, signal);
        return { ...(await target.registry.helpRepairRunState(input)), home: target.home };
      });
    },
  };
}

/** Keep the direct recovery tool's established evidence presentation. */
export function renderWorkflowEvidence(evidence: WorkflowRecoveryEvidence): string {
  const sections = evidence.sections.map(({ name, text }) => `--- ${name} ---\n${text}`);
  return `Workflow: ${evidence.record.displayName} (${evidence.runKey})\n${sections.length ? '' : 'No durable evidence files found.\n'}--- run.json ---\n${JSON.stringify(evidence.record, null, 2)}${sections.length ? '\n' + sections.join('\n') : ''}`;
}
