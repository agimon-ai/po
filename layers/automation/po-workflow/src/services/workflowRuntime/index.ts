export {
  assertWorkflowEnvironment,
  captureWorkflowEnvironment,
  resolveBoundWorkflowEnvironment,
  sameEnvironmentBinding,
  type CapturedWorkflowEnvironment,
} from './environment';
export { makeWorkflowRunQueue } from './queue';

import { BACKGROUND_CONTEXT, getOrThrow } from '@agimon-ai/po-core/platform';
import type { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { Cause, Effect, Exit } from 'effect';
import { Digest } from 'effect/crypto';

import {
  type WorkflowBoundaryFailure,
  workflowBoundaryCause,
  workflowBoundaryFailure,
} from '../../dataTypes/workflowBoundaryFailure';
import { WorkflowCapabilityError } from '../../dataTypes/WorkflowCapabilityError';
import { WorkflowLifecycleError } from '../../dataTypes/WorkflowLifecycleError';
import { runWorkflowBoundary } from '../workflowInvocation';
import type { WorkflowMountOptions, WorkflowRuntimeContext, WorkflowShellOutputOptions } from './type';

export type { WorkflowMountOptions, WorkflowShellOutputOptions } from './type';

/** Preserve domain errors across Promise-only host and database ports. Unwrap with workflowBoundaryCause. */
export function workflowPromise<A>(
  thunk: (signal: AbortSignal) => Promise<A>,
): Effect.Effect<A, WorkflowBoundaryFailure> {
  return Effect.tryPromise({ try: thunk, catch: workflowBoundaryFailure });
}

/** Explicit invocation adapter for unmounted tests and CLI entrypoints that have no plugin generation. */
export const createUnmountedWorkflowInvocation = (): typeof PoInvocation.Service => ({
  runExit: Effect.runPromiseExit,
});

/** Await typed host dispatch readiness when provided, then probe admission once.
 * Never retry history reads, revival or dispatch with polling loops. */
export const awaitWorkflowMountEffect = Effect.fnUntraced(function* (
  invocation: typeof PoInvocation.Service,
  options?: WorkflowMountOptions,
) {
  if (options?.awaitDispatchReady) {
    const ready = options.awaitDispatchReady;
    yield* Effect.tryPromise({
      try: (fiberSignal) =>
        ready({
          signal: options.signal ? AbortSignal.any([options.signal, fiberSignal]) : fiberSignal,
        }),
      catch: workflowBoundaryFailure,
    });
  }
  const exit = yield* Effect.promise(() =>
    invocation.runExit(Effect.void, options?.signal ? { signal: options.signal } : undefined),
  );
  if (Exit.isSuccess(exit)) return;
  if (!Cause.hasInterruptsOnly(exit.cause)) return yield* Effect.failCause(exit.cause);
  return yield* Effect.interrupt;
});

/** Effect-native SHA-256 hex digest composing the digest service directly. */
export const workflowDigestEffect = Effect.fnUntraced(function* (
  digest: typeof Digest.Digest.Service,
  bytes: Uint8Array,
) {
  return yield* digest.digestHex(Digest.sha256, bytes);
});

export function workflowDigest(invocation: typeof PoInvocation.Service, digest: typeof Digest.Digest.Service) {
  return async (bytes: Uint8Array): Promise<string> => {
    const result = await invocation.runExit(workflowDigestEffect(digest, bytes));
    if (Exit.isFailure(result)) throw workflowBoundaryCause(Cause.squash(result.cause));
    return result.value;
  };
}
/** Hash the exact UTF-8 or binary payload used by durable workflow identities. */
export async function workflowSha256(
  host: Pick<WorkflowRuntimeContext, 'sha256Hex'>,
  value: string | Uint8Array,
): Promise<string> {
  const bytes = typeof value === 'string' ? new TextEncoder().encode(value) : value;
  if (host.sha256Hex) return host.sha256Hex(bytes);
  const digest = await crypto.subtle.digest('SHA-256', new Uint8Array(bytes));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** The runtime's shell, or the typed refusal a host without one gives. */
export function requireShell(
  runtime: Pick<WorkflowRuntimeContext, 'shell'>,
): NonNullable<WorkflowRuntimeContext['shell']> {
  if (runtime.shell === undefined)
    throw new WorkflowCapabilityError({
      code: 'WORKFLOW_SHELL_UNAVAILABLE',
      message: 'This host has no shell to run this command.',
    });
  return runtime.shell;
}

/** Freeze the admitted environment too, so concurrent runs cannot mutate each other's facts. */
export function createWorkflowRuntime(
  input: Omit<WorkflowRuntimeContext, 'ioContext'> & Partial<Pick<WorkflowRuntimeContext, 'ioContext'>>,
): WorkflowRuntimeContext {
  return Object.freeze({
    ...input,
    baseEnvironment: Object.freeze({ ...input.baseEnvironment }),
    ioContext: input.ioContext ?? BACKGROUND_CONTEXT,
  });
}

/** Effect-native bounded command on the admitted platform, without inheriting the server process environment. */
export const workflowShellOutputEffect = Effect.fnUntraced(function* (
  runtime: WorkflowRuntimeContext,
  command: string | readonly string[],
  options: WorkflowShellOutputOptions = {},
) {
  const shell = yield* Effect.try({
    try: () => requireShell(runtime),
    catch: (error) => (error instanceof WorkflowCapabilityError ? error : workflowBoundaryFailure(error)),
  });
  let output = '';
  const env = Object.fromEntries(
    Object.entries(options.environment ?? runtime.baseEnvironment).filter(
      (entry): entry is [string, string] => entry[1] !== undefined,
    ),
  );
  const raw = yield* Effect.tryPromise({
    try: () =>
      shell.exec(
        typeof command === 'string' ? command : [...command],
        {
          cwd: options.cwd ?? runtime.cwd,
          env,
          inheritEnv: false,
          // po/shell counts its timeout in seconds.
          ...(options.timeoutMs === undefined ? {} : { timeout: options.timeoutMs / 1000 }),
          onOutput: (text) => {
            output += text;
          },
        },
        runtime.ioContext,
      ),
    catch: workflowBoundaryFailure,
  });
  const result = yield* Effect.try({
    try: () => getOrThrow(raw),
    catch: workflowBoundaryFailure,
  });
  if (result.exitCode !== 0)
    return yield* new WorkflowLifecycleError({
      message: `Workflow command exited with code ${result.exitCode}: ${typeof command === 'string' ? command : command.join(' ')}\n${output}`,
    });
  return output;
});

/** A bounded command on the admitted platform, without inheriting the server process environment. */
export async function workflowShellOutput(
  runtime: WorkflowRuntimeContext,
  command: string | readonly string[],
  options: WorkflowShellOutputOptions = {},
): Promise<string> {
  return runWorkflowBoundary(
    runtime.invocation ?? createUnmountedWorkflowInvocation(),
    'shell_output',
    workflowShellOutputEffect(runtime, command, options),
  );
}
