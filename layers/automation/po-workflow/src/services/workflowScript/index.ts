import { Deferred, Effect, Exit, Option } from 'effect';

import { type WorkflowBoundaryFailure, workflowBoundaryFailure } from '../../dataTypes/workflowBoundaryFailure';
import { WorkflowConfigurationError, WorkflowExecutionError } from '../../dataTypes/workflowErrors';
import { errnoCode, type WorkflowSignal } from '../../dataTypes/workflowPlatform';
import { runWorkflowBoundary } from '../workflowInvocation';
import { createUnmountedWorkflowInvocation } from '../workflowRuntime';
import type { WorkflowScriptJson, WorkflowScriptRequest, WorkflowScriptResult, WorkflowScriptRuntime } from './type';

export type { WorkflowScriptJson, WorkflowScriptRequest, WorkflowScriptResult } from './type';

const invalidScript = (message: string) => new WorkflowConfigurationError({ message });
const scriptFailure = (message: string) => new WorkflowExecutionError({ message });
// safety-cap: 1 MiB workflow script abort cap and stdin/stderr bounds
const WORKFLOW_SCRIPT_INPUT_SAFETY_BYTES = 65_536;
const WORKFLOW_SCRIPT_OUTPUT_SAFETY_BYTES = 1_048_576;
const WORKFLOW_SCRIPT_STDERR_SAFETY_BYTES = 65_536;
export const PROCESS_GROUP_GRACE_MS = 100;

function byteLimit(value: number | undefined, ceiling: number): number {
  const limit = value ?? ceiling;
  if (!Number.isInteger(limit) || limit < 1 || limit > ceiling)
    throw invalidScript(`Workflow script byte limit must be between 1 and ${ceiling}.`);
  return limit;
}

interface WorkflowScriptState {
  readonly child: ReturnType<WorkflowScriptRuntime['workflowHost']['spawn']>;
  readonly group: number | undefined;
  readonly exitedDeferred: Deferred.Deferred<void>;
  readonly closedDeferred: Deferred.Deferred<void>;
  closed: boolean;
  sigtermSent: boolean;
  sigkillSent: boolean;
  cleanupAbortListener: (() => void) | undefined;
}

function validateWorkflowScriptRequest(request: WorkflowScriptRequest): {
  readonly input: string;
  readonly outputLimit: number;
  readonly stderrLimit: number;
} {
  request.signal.throwIfAborted();
  const inputLimit = byteLimit(request.maxInputBytes, WORKFLOW_SCRIPT_INPUT_SAFETY_BYTES);
  const outputLimit = byteLimit(request.maxOutputBytes, WORKFLOW_SCRIPT_OUTPUT_SAFETY_BYTES);
  const stderrLimit = byteLimit(request.maxStderrBytes, WORKFLOW_SCRIPT_STDERR_SAFETY_BYTES);
  if (!Number.isInteger(request.timeoutMs) || request.timeoutMs < 1 || request.timeoutMs > 2_147_483_647)
    throw invalidScript('Workflow script timeout must be a positive timer-safe integer.');
  if (
    typeof request.command !== 'string' ||
    !request.command ||
    request.command.includes('\0') ||
    typeof request.cwd !== 'string' ||
    !request.cwd ||
    request.cwd.includes('\0') ||
    (request.args !== undefined &&
      (!Array.isArray(request.args) || request.args.some((arg) => typeof arg !== 'string' || arg.includes('\0'))))
  )
    throw invalidScript('Workflow script requires a static command, arguments and working directory.');
  const encoder = new TextEncoder();
  let input: string;
  try {
    const encoded = JSON.stringify(request.input, (_key, value: unknown) => {
      if (
        value === undefined ||
        typeof value === 'function' ||
        typeof value === 'symbol' ||
        typeof value === 'bigint' ||
        (typeof value === 'number' && !Number.isFinite(value))
      )
        throw invalidScript('Invalid JSON input.');
      return value;
    });
    if (encoded === undefined || encoder.encode(encoded).byteLength > inputLimit)
      throw invalidScript('Invalid JSON input.');
    input = encoded;
  } catch {
    throw invalidScript('Workflow script input must be bounded JSON.');
  }
  request.signal.throwIfAborted();
  return { input, outputLimit, stderrLimit };
}

/** Bounded JSON-only process bridge expressed as an Effect with uninterruptible POSIX group reaping. */
export function runWorkflowScriptEffect(
  runtime: WorkflowScriptRuntime,
  request: WorkflowScriptRequest,
): Effect.Effect<WorkflowScriptResult, WorkflowBoundaryFailure> {
  return Effect.gen(function* () {
    const { input, outputLimit, stderrLimit } = yield* Effect.try({
      try: () => validateWorkflowScriptRequest(request),
      catch: (error) => workflowBoundaryFailure(error instanceof Error ? error : invalidScript(String(error))),
    });

    const signalGroup = (state: WorkflowScriptState, signal: WorkflowSignal): void => {
      if (state.group === undefined) {
        state.sigkillSent = true;
        state.child.kill(signal);
        return;
      }
      if (signal === 'SIGTERM') state.sigtermSent = true;
      if (signal === 'SIGKILL') state.sigkillSent = true;
      try {
        runtime.workflowHost.signal(-state.group, signal);
      } catch (error) {
        if (errnoCode(error) !== 'ESRCH') throw error;
      }
    };

    const trySignalGroup = (
      state: WorkflowScriptState,
      signal: WorkflowSignal,
    ): WorkflowBoundaryFailure | undefined => {
      try {
        signalGroup(state, signal);
        return undefined;
      } catch {
        return workflowBoundaryFailure(scriptFailure('Workflow script process-group cleanup failed.'));
      }
    };

    const acquire = Effect.gen(function* () {
      const child = yield* Effect.try({
        try: () =>
          runtime.workflowHost.spawn(request.command, request.args ?? [], {
            cwd: request.cwd,
            env: request.environment,
            stdio: ['pipe', 'pipe', 'pipe'],
            detached: runtime.workflowHost.platform !== 'win32',
          }),
        catch: () => workflowBoundaryFailure(scriptFailure('Workflow script could not start.')),
      });
      const exitedDeferred = yield* Deferred.make<void>();
      const closedDeferred = yield* Deferred.make<void>();
      const state: WorkflowScriptState = {
        child,
        group: runtime.workflowHost.platform !== 'win32' && child.pid !== undefined ? child.pid : undefined,
        exitedDeferred,
        closedDeferred,
        closed: false,
        sigtermSent: false,
        sigkillSent: false,
        cleanupAbortListener: undefined,
      };
      return state;
    });

    const reap = (state: WorkflowScriptState): Effect.Effect<WorkflowBoundaryFailure | undefined> =>
      Effect.gen(function* () {
        state.cleanupAbortListener?.();
        state.cleanupAbortListener = undefined;
        let cleanupError: WorkflowBoundaryFailure | undefined;
        if (state.group !== undefined) {
          if (!state.closed) {
            if (!state.sigtermSent) {
              cleanupError = trySignalGroup(state, 'SIGTERM') ?? cleanupError;
            }
            yield* Deferred.await(state.closedDeferred).pipe(
              Effect.timeoutOrElse({
                duration: PROCESS_GROUP_GRACE_MS,
                orElse: () => Effect.void,
              }),
            );
          }
          if (!state.sigkillSent) {
            cleanupError = trySignalGroup(state, 'SIGKILL') ?? cleanupError;
          }
        } else if (!state.closed && !state.sigkillSent) {
          cleanupError = trySignalGroup(state, 'SIGKILL') ?? cleanupError;
        }
        return cleanupError;
      });

    const use = (state: WorkflowScriptState): Effect.Effect<WorkflowScriptResult, WorkflowBoundaryFailure> =>
      Effect.gen(function* () {
        const encoder = new TextEncoder();
        const decoder = new TextDecoder('utf-8', { fatal: false, ignoreBOM: true });
        let outputBytes = 0;
        let output = '';
        const stderr = new Uint8Array(stderrLimit);
        let stderrBytes = 0;

        const waitForResult = Effect.callback<WorkflowScriptResult, WorkflowBoundaryFailure>((resume) => {
          let settled = false;
          let stopping: WorkflowBoundaryFailure | undefined;

          const settle = (outcome: Effect.Effect<WorkflowScriptResult, WorkflowBoundaryFailure>): void => {
            if (settled) return;
            settled = true;
            state.cleanupAbortListener?.();
            state.cleanupAbortListener = undefined;
            resume(outcome);
          };

          const stop = (message: string): void => {
            if (settled || stopping !== undefined) return;
            stopping = workflowBoundaryFailure(scriptFailure(message));
            try {
              signalGroup(state, state.group === undefined ? 'SIGKILL' : 'SIGTERM');
            } catch {
              stopping = workflowBoundaryFailure(scriptFailure(`${message} Process termination failed.`));
            }
            settle(Effect.fail(stopping));
          };

          const abort = (): void => stop('Workflow script was cancelled.');
          request.signal.addEventListener('abort', abort, { once: true });
          state.cleanupAbortListener = () => request.signal.removeEventListener('abort', abort);

          state.child.once('error', () => {
            state.closed = true;
            Deferred.doneUnsafe(state.closedDeferred, Exit.void);
            settle(Effect.fail(workflowBoundaryFailure(scriptFailure('Workflow script could not start.'))));
          });

          state.child.once('exit', () => {
            if (settled || state.group === undefined) return;
            try {
              signalGroup(state, 'SIGTERM');
            } catch {
              stop('Workflow script process-group cleanup failed.');
              return;
            }
            Deferred.doneUnsafe(state.exitedDeferred, Exit.void);
          });

          const inputError = (error: unknown): void => {
            // Scripts may return JSON without reading stdin. Exit and output checks still decide success.
            if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'EPIPE') return;
            stop('Workflow script could not receive its input.');
          };

          state.child.stdin?.on('error', inputError);
          state.child.stdout?.on('error', () => stop('Workflow script output stream failed.'));
          state.child.stderr?.on('error', () => stop('Workflow script diagnostic stream failed.'));

          state.child.stdout?.on('data', (chunk: Uint8Array | string) => {
            if (settled) return;
            const bytes = typeof chunk === 'string' ? encoder.encode(chunk) : chunk;
            outputBytes += bytes.length;
            if (outputBytes > outputLimit) stop('Workflow script output exceeded its byte limit.');
            else output += decoder.decode(bytes, { stream: true });
          });

          state.child.stderr?.on('data', (chunk: Uint8Array | string) => {
            if (settled) return;
            const bytes = typeof chunk === 'string' ? encoder.encode(chunk) : chunk;
            const tail = bytes.subarray(-stderrLimit);
            const retained = Math.min(stderrBytes, stderrLimit - tail.length);
            stderr.copyWithin(0, stderrBytes - retained, stderrBytes);
            stderr.set(tail, retained);
            stderrBytes = retained + tail.length;
          });

          state.child.once('close', (code) => {
            state.closed = true;
            Deferred.doneUnsafe(state.closedDeferred, Exit.void);
            if (settled) return;
            if (stopping) {
              settle(Effect.fail(stopping));
              return;
            }
            if (code !== 0) {
              settle(
                Effect.fail(
                  workflowBoundaryFailure(scriptFailure(`Workflow script failed with exit code ${code ?? 'unknown'}.`)),
                ),
              );
              return;
            }
            try {
              const parsed: unknown = JSON.parse(output + decoder.decode(), (_key, value: unknown) => {
                if (typeof value === 'number' && !Number.isFinite(value))
                  throw scriptFailure('Non-finite JSON output.');
                return value;
              });
              settle(
                Effect.succeed({
                  exitCode: 0,
                  output: parsed as WorkflowScriptJson,
                  stderr: decoder.decode(stderr.subarray(0, stderrBytes)),
                }),
              );
            } catch {
              settle(
                Effect.fail(
                  workflowBoundaryFailure(scriptFailure('Workflow script must return one JSON value on stdout.')),
                ),
              );
            }
          });

          if (request.signal.aborted) abort();
          else if (!state.child.stdin || !state.child.stdout || !state.child.stderr)
            stop('Workflow script requires piped input and output.');
          else {
            try {
              state.child.stdin.end(input);
            } catch (error) {
              inputError(error);
            }
          }

          return Effect.sync(() => {
            settled = true;
            state.cleanupAbortListener?.();
            state.cleanupAbortListener = undefined;
          });
        });

        const escalateAfterExit =
          state.group === undefined
            ? Effect.never
            : Deferred.await(state.exitedDeferred).pipe(
                Effect.andThen(Effect.sleep(PROCESS_GROUP_GRACE_MS)),
                Effect.andThen(
                  Effect.try({
                    try: () => {
                      if (!state.closed && !state.sigkillSent) signalGroup(state, 'SIGKILL');
                    },
                    catch: () =>
                      workflowBoundaryFailure(scriptFailure('Workflow script process-group cleanup failed.')),
                  }),
                ),
                Effect.andThen(Effect.never),
              );

        const raced = yield* Effect.raceFirst(waitForResult, escalateAfterExit).pipe(
          Effect.timeoutOption(request.timeoutMs),
        );

        if (Option.isNone(raced)) {
          return yield* workflowBoundaryFailure(scriptFailure('Workflow script timed out.'));
        }
        return raced.value;
      });

    return yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const state = yield* acquire;
        const exit = yield* Effect.exit(restore(use(state)));
        const cleanupError = yield* reap(state);
        if (cleanupError) return yield* cleanupError;
        return yield* exit;
      }),
    );
  });
}

/** Bounded JSON-only process bridge. Successful execution is not an acceptance verdict. */
export async function runWorkflowScript(
  runtime: WorkflowScriptRuntime,
  request: WorkflowScriptRequest,
): Promise<WorkflowScriptResult> {
  return await runWorkflowBoundary(
    runtime.invocation ?? createUnmountedWorkflowInvocation(),
    'workflow_script',
    runWorkflowScriptEffect(runtime, request),
  );
}
