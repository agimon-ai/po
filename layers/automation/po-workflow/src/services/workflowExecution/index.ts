import { resolveRootSessionId } from '@agimon-ai/po-session/childProcess';
import type { AgentToolUpdateCallback, ExtensionContext } from '@earendil-works/pi-coding-agent';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { Clock, Effect } from 'effect';
import { z } from 'zod';

import { WorkflowAuthorizationError } from '../../dataTypes/WorkflowAuthorizationError';
import { WorkflowConfigurationError } from '../../dataTypes/WorkflowConfigurationError';
import { WorkflowExecutionError } from '../../dataTypes/WorkflowExecutionError';
import { type Workflow, type WorkflowRunRecord, type WorkflowAdmissionMetadata } from '../../schemas/workflowEngine';
import {
  launchedRunSummary,
  launchHandoffSummary,
  PO_SESSION_ENV,
  resolveMaxConcurrent,
  toolResultText,
  withOptions,
} from '../piToolBridge';
import { type EmbeddedWorkflowFeature } from '../workflowEngine';
import { runWorkflowBoundary } from '../workflowInvocation';
import { WorkflowParserService } from '../WorkflowParserService';
import { createUnmountedWorkflowInvocation, workflowPromise } from '../workflowRuntime';
import type { WorkflowRuntimeContext } from '../workflowRuntime/type';

const AGIFLOW_JOB_ID_ENV = 'AGIFLOW_JOB_ID';
const AGIFLOW_JOB_KIND_ENV = 'AGIFLOW_JOB_KIND';
const AGIFLOW_PROJECT_ID_ENV = 'AGIFLOW_PROJECT_ID';

import { WORKFLOW_LAUNCH_ID_ENV, LAUNCH_WORKFLOW_TOOL_NAME } from '../../constants/workflow';

export type WorkflowLaunchInput = z.infer<ReturnType<EmbeddedWorkflowFeature['runTool']['getInputSchema']>> & {
  admission?: WorkflowAdmissionMetadata;
  /** Host-only: the launcher's validated copy, run instead of the file at workflowPath. */
  definition?: Workflow;
};

/**
 * Where a launch was answered from, which decides what the caller is told.
 *
 * Tagged rather than inferred from an absent field: the failure carries an
 * `unknown`, and `unknown` includes `undefined`, so only a tag can tell a
 * rejection apart from a result.
 */
export type LaunchOutcome = { kind: 'value'; result: CallToolResult } | { kind: 'error'; error: unknown };
export type LaunchAck =
  | { kind: 'settled'; outcome: LaunchOutcome }
  | { kind: 'record'; record: WorkflowRunRecord }
  | { kind: 'handoff' };

/** How often the registry is asked whether the launch has produced a run. */
const LAUNCH_ACK_POLL_MS = 500;
/**
 * How long to wait for that before answering without a run key.
 *
 * Long enough to cover a launcher that is merely slow, short enough that a
 * caller is never left holding a turn open for a launcher that will not answer.
 */
const LAUNCH_ACK_TIMEOUT_MS = 15_000;

export interface LaunchedRunQuery {
  /** The id this launch put in its run's environment; a run carrying it is this launch's. */
  launchId: string;
  sessionId: string | undefined;
  /** Epoch milliseconds the launch began, so an earlier run cannot match. */
  since: number;
  workflowPath: string;
}

/** What a launch reads off its caller: whose run it is. A Pi context is one; a server session adapts to it. */
export interface WorkflowLaunchContext {
  readonly sessionManager: { getSessionId(): string };
}

export interface WorkflowLaunchExecutorDependencies<Ctx extends WorkflowLaunchContext = ExtensionContext> {
  readonly environment: Readonly<Record<string, string | undefined>>;
  activeRunCount?: () => Promise<number>;
  onLaunch?: (ctx: Ctx) => Promise<void> | void;
  observeSession?: (sessionId: string | undefined) => void;
  rejectRunner?: (workflowPath: string, runner: string) => string | undefined;
  runTool: Pick<EmbeddedWorkflowFeature['runTool'], 'execute'>;
  trackPendingRun: <T>(run: Promise<T>) => Promise<T>;
  /**
   * The run this launch registered, or undefined while none has appeared.
   *
   * Its presence is what lets a launch answer on the registry instead of on the
   * launcher process exiting. Left out, the launch waits for the process, which
   * is the behaviour every caller had before.
   */
  findLaunchedRun?: (query: LaunchedRunQuery) => Promise<WorkflowRunRecord | undefined>;
  /** Report a launch that fails after this call already answered "started". */
  onLateFailure?: (error: unknown, ctx: Ctx) => void;
  runtime?: WorkflowRuntimeContext;
  launchAckPollMs?: number;
  launchAckTimeoutMs?: number;
}

export interface WorkflowLaunchExecutor<Ctx extends WorkflowLaunchContext = ExtensionContext> {
  execute(
    input: WorkflowLaunchInput,
    ctx: Ctx,
    onUpdate?: AgentToolUpdateCallback<{ tool: string }>,
  ): Promise<CallToolResult>;
}

export function reportProgress(
  onUpdate: AgentToolUpdateCallback<{ tool: string }> | undefined,
  tool: string,
  message: string,
): void {
  onUpdate?.({ content: [{ type: 'text', text: message }], details: { tool } });
}

export const launchFailureOptions = [
  'Report the failure to the user with the error above. A launch failure is usually a bad workflow path, a missing launcher, or a workflow whose own pre-conditions refused.',
  'list_workflows: confirm the workflow path exists and its description matches the work, if the path may be wrong.',
  'workflow_run with action status: check whether an earlier attempt is already running before launching again.',
];

/**
 * An Error, whatever the launch rejected with.
 *
 * A rejection reaches here as `unknown` because it crossed a promise boundary,
 * and rethrowing that as-is hands Pi's tool layer something it cannot read a
 * message or a stack off. The original is kept as the cause rather than
 * flattened into a string.
 */
function asError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value), { cause: value });
}

/**
 * Wait for whichever answer arrives first: the launch settling, the run
 * appearing in the registry, or the budget running out.
 *
 * A launch that delegates to a terminal launcher settles when that launcher's
 * whole process chain closes, which on a loaded machine has been measured
 * minutes after the run itself was registered and working. The registry is the
 * earlier and more truthful signal: a run recorded there is a run that started.
 */
async function awaitLaunchAck<Ctx extends WorkflowLaunchContext>(
  settled: Promise<LaunchOutcome>,
  dependencies: WorkflowLaunchExecutorDependencies<Ctx>,
  query: LaunchedRunQuery,
): Promise<LaunchAck> {
  const findLaunchedRun = dependencies.findLaunchedRun;
  if (!findLaunchedRun) return { kind: 'settled', outcome: await settled };

  return awaitRunAck(
    settled,
    () => findLaunchedRun(query),
    dependencies.launchAckPollMs,
    dependencies.launchAckTimeoutMs,
    dependencies.runtime,
  );
}

/**
 * Non-cancelling Effect observation race for a dispatched launch or recovery.
 *
 * Racing only the observer ensures a timeout or session retirement never cancels
 * or redispatches the underlying launch.
 */
export const awaitRunAckEffect = (
  settled: Promise<LaunchOutcome>,
  find: () => Promise<WorkflowRunRecord | undefined>,
  pollMs = LAUNCH_ACK_POLL_MS,
  timeoutMs = LAUNCH_ACK_TIMEOUT_MS,
): Effect.Effect<LaunchAck> => {
  // Race only the observer. A timeout or retirement must not cancel or redispatch the launch.
  const observe = Effect.gen(function* (): Effect.fn.Return<LaunchAck> {
    const deadline = (yield* Clock.currentTimeMillis) + timeoutMs;
    for (;;) {
      yield* Effect.sleep(pollMs);
      const record = yield* workflowPromise(find).pipe(Effect.orElseSucceed(() => undefined));
      if (record) return { kind: 'record', record };
      if ((yield* Clock.currentTimeMillis) >= deadline) return { kind: 'handoff' };
    }
  });
  const completion = Effect.map(
    Effect.promise(() => settled),
    (outcome): LaunchAck => ({ kind: 'settled', outcome }),
  );
  return Effect.raceFirst(completion, observe);
};

export async function awaitRunAck(
  settled: Promise<LaunchOutcome>,
  find: () => Promise<WorkflowRunRecord | undefined>,
  pollMs = LAUNCH_ACK_POLL_MS,
  timeoutMs = LAUNCH_ACK_TIMEOUT_MS,
  runtime?: WorkflowRuntimeContext,
): Promise<LaunchAck> {
  const invocation = runtime?.invocation ?? createUnmountedWorkflowInvocation();
  return runWorkflowBoundary(invocation, 'launch', awaitRunAckEffect(settled, find, pollMs, timeoutMs));
}

/**
 * Carry a failure that lands after the caller was told the run started.
 *
 * Answering early trades the launcher's exit code for timeliness. Dropping that
 * code entirely is not part of the trade: a launch that fails a minute later
 * would otherwise leave a user waiting on a run that never existed.
 */
function reportLateFailure<Ctx extends WorkflowLaunchContext>(
  settled: Promise<LaunchOutcome>,
  dependencies: WorkflowLaunchExecutorDependencies<Ctx>,
  ctx: Ctx,
): void {
  void settled.then((outcome) => {
    if (outcome.kind === 'error') {
      dependencies.onLateFailure?.(asError(outcome.error), ctx);
      return;
    }
    if (outcome.result.isError) {
      dependencies.onLateFailure?.(
        new WorkflowExecutionError({
          code: 'WORKFLOW_LAUNCH_FAILED',
          message: toolResultText(outcome.result) || 'Workflow launch failed.',
        }),
        ctx,
      );
    }
  });
}

export function createWorkflowLaunchExecutor<Ctx extends WorkflowLaunchContext = ExtensionContext>(
  dependencies: WorkflowLaunchExecutorDependencies<Ctx>,
): WorkflowLaunchExecutor<Ctx> {
  return {
    async execute(input, ctx, onUpdate) {
      const sessionId = resolveRootSessionId(ctx.sessionManager.getSessionId(), dependencies.environment);
      dependencies.observeSession?.(sessionId);
      const agiflowJobKind = input.env?.[AGIFLOW_JOB_KIND_ENV]?.trim();
      const agiflowJobId = input.env?.[AGIFLOW_JOB_ID_ENV]?.trim();
      const explicitProjectId = input.env?.[AGIFLOW_PROJECT_ID_ENV]?.trim();
      if (Boolean(agiflowJobKind) !== Boolean(agiflowJobId)) {
        throw new WorkflowConfigurationError({
          code: 'WORKFLOW_LAUNCH_CONFIG_INVALID',
          message: 'Agiflow workflow launches require AGIFLOW_JOB_KIND and AGIFLOW_JOB_ID together.',
        });
      }
      if (agiflowJobKind && agiflowJobKind !== 'task' && agiflowJobKind !== 'work-unit') {
        throw new WorkflowConfigurationError({
          code: 'WORKFLOW_LAUNCH_CONFIG_INVALID',
          message: 'Agiflow workflow launches require AGIFLOW_JOB_KIND to be task or work-unit.',
        });
      }
      if (agiflowJobKind && !explicitProjectId) {
        throw new WorkflowConfigurationError({
          code: 'WORKFLOW_LAUNCH_CONFIG_INVALID',
          message: 'Agiflow workflow launches require AGIFLOW_PROJECT_ID with the job identity.',
        });
      }
      if (
        agiflowJobKind &&
        !input.prompt?.trim() &&
        Object.hasOwn(
          (
            input.definition ??
            (dependencies.runtime &&
              (await new WorkflowParserService(dependencies.runtime).parseWorkflowFile(input.workflowPath)))
          )?.on ?? {},
          'user_prompt',
        )
      ) {
        throw new WorkflowConfigurationError({
          code: 'WORKFLOW_LAUNCH_CONFIG_INVALID',
          message:
            'Agiflow workflow launches require a non-empty prompt so user_prompt runs do not wait for terminal input.',
        });
      }
      reportProgress(onUpdate, LAUNCH_WORKFLOW_TOOL_NAME, 'Checking workflow capacity...');
      const maxConcurrent = resolveMaxConcurrent(dependencies.environment);
      const active = (await dependencies.activeRunCount?.()) ?? 0;
      if (active >= maxConcurrent) {
        throw new WorkflowConfigurationError({
          code: 'WORKFLOW_CAPACITY_EXCEEDED',
          message: withOptions(`This session is at capacity: ${active}/${maxConcurrent} workflows running.`, [
            'Wait for a running workflow to finish, then launch again. The extension reports each one as it ends.',
            'workflow_run with action status: show what is running, so the user can judge whether something is stuck.',
            'workflow_run with action stop: free a slot by stopping a run the user no longer wants.',
          ]),
          context: { active, maxConcurrent },
        });
      }

      if (input.runner) {
        const rejection = dependencies.rejectRunner?.(input.workflowPath, input.runner);
        if (rejection)
          throw new WorkflowAuthorizationError({
            code: 'WORKFLOW_RUNNER_REJECTED',
            message: rejection,
            context: { workflowPath: input.workflowPath, runner: input.runner },
          });
      }
      reportProgress(onUpdate, LAUNCH_WORKFLOW_TOOL_NAME, `Launching workflow ${input.workflowPath}...`);
      const workflowEnv = { ...input.env };
      const dispatcherContextFile = dependencies.environment.AGIFLOW_DISPATCH_CONTEXT_FILE;
      const dispatcherProjectId = dependencies.environment[AGIFLOW_PROJECT_ID_ENV]?.trim();
      if (
        dispatcherContextFile &&
        agiflowJobKind &&
        dispatcherProjectId &&
        explicitProjectId &&
        dispatcherProjectId !== explicitProjectId
      ) {
        throw new WorkflowConfigurationError({
          code: 'WORKFLOW_LAUNCH_PROJECT_CONFLICT',
          message: `Agiflow workflow project identity conflicts with the dispatcher context (${explicitProjectId} versus ${dispatcherProjectId}).`,
          context: { explicitProjectId, dispatcherProjectId },
        });
      }
      if (dispatcherContextFile) {
        for (const key of [
          'AGIFLOW_ORGANIZATION_ID',
          'AGIFLOW_PROJECT_ID',
          'AGIFLOW_DEVICE_ID',
          'BACKEND_AGIFLOW_API_ENDPOINT',
          'AGIFLOW_DISPATCH_SECRET_FILE',
        ] as const) {
          const hostValue = dependencies.environment[key];
          if (hostValue) workflowEnv[key] = hostValue;
        }
      }
      const since = Date.now();
      const launchId = crypto.randomUUID();
      const launch = dependencies.trackPendingRun(
        dependencies.runTool.execute({
          ...input,
          env: { ...workflowEnv, [PO_SESSION_ENV]: sessionId, [WORKFLOW_LAUNCH_ID_ENV]: launchId },
        }),
      );
      // Folded into a value before anything races it. A promise this function
      // may stop awaiting must never be able to reject unobserved, which in
      // Node ends the whole process, Pi's TUI included.
      const settled = foldOutcome(launch);

      const ack = await awaitLaunchAck(settled, dependencies, {
        launchId,
        sessionId,
        since,
        workflowPath: input.workflowPath,
      });

      if (ack.kind === 'settled') {
        const outcome = ack.outcome;
        if (outcome.kind === 'error') throw asError(outcome.error);
        const result = outcome.result;
        if (result.isError)
          throw new WorkflowExecutionError({
            code: 'WORKFLOW_LAUNCH_FAILED',
            message: withOptions(toolResultText(result) || 'Workflow launch failed.', launchFailureOptions),
          });
        await dependencies.onLaunch?.(ctx);
        return result;
      }

      reportLateFailure(settled, dependencies, ctx);
      await dependencies.onLaunch?.(ctx);
      return {
        ...(ack.kind === 'record' && ack.record.selectionWarnings?.length
          ? {
              selectionWarnings: ack.record.selectionWarnings,
              structuredContent: { selectionWarnings: ack.record.selectionWarnings },
            }
          : {}),
        content: [
          {
            type: 'text',
            text: ack.kind === 'record' ? launchedRunSummary(ack.record) : launchHandoffSummary(input.workflowPath),
          },
        ],
      };
    },
  };
}

export function foldOutcome(promise: Promise<CallToolResult>): Promise<LaunchOutcome> {
  return promise.then(
    (result): LaunchOutcome => ({ kind: 'value', result }),
    (error: unknown): LaunchOutcome => ({ kind: 'error', error }),
  );
}
