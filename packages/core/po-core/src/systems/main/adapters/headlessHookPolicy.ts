import { Effect } from 'effect';

import type { PoBoundaryFailure } from '../../../dataTypes/effectBoundaryErrors';
import type { PoHeadlessExecutionContext, PoHeadlessHook } from '../../../exports/headless';
import { poBoundaryFailure, runPoBoundaryPromise } from '../../../schemas/effectBoundary';
import { PO_HEADLESS_HOOK_STAGES, type PoHeadlessHookStage } from '../../../schemas/headlessCapabilities';
import type { HeadlessHostOptions } from '../types/headlessHost';
import { isBlockingPolicyHookEligible, type Owned } from './headlessHostSupport';

const DEFAULT_BEST_EFFORT_TIMEOUT_MS = 5_000;
const HOOK_NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;
export function isPoHeadlessHookStage(value: unknown): value is PoHeadlessHookStage {
  return typeof value === 'string' && (PO_HEADLESS_HOOK_STAGES as readonly string[]).includes(value);
}

export function normalizeHookStage(stage: unknown): PoHeadlessHookStage {
  return isPoHeadlessHookStage(stage) ? stage : 'normal';
}

export function isValidHookName(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 64 && HOOK_NAME_PATTERN.test(value);
}

export function sanitizeHookNames(values: readonly string[] | undefined): readonly string[] {
  return Array.isArray(values) ? [...new Set(values.filter(isValidHookName))] : [];
}
export function assertHookPolicy(hook: PoHeadlessHook): void {
  if (hook.stage !== undefined && !isPoHeadlessHookStage(hook.stage))
    throw new Error(
      `Hook '${hook.name ?? hook.event}' has invalid stage '${String(hook.stage)}'. Expected one of: ${PO_HEADLESS_HOOK_STAGES.join(', ')}.`,
    );
  if (hook.failure === 'block' && !isBlockingPolicyHookEligible(hook.event))
    throw new Error(
      `Hook '${hook.name ?? hook.event}' can only set failure: 'block' on 'operation_before', not '${hook.event}'.`,
    );
  if (hook.failure === 'block' && hook.bestEffort === true)
    throw new Error(
      `Hook '${hook.name ?? hook.event}' cannot set both failure: 'block' and bestEffort: true; a fail-closed hook must never be skipped.`,
    );
}
function fenceMethodObject<T>(target: T, isRevoked: () => boolean, label: string): T {
  if (typeof target !== 'object' || target === null) return target;
  return new Proxy(target, {
    get(obj, prop, receiver) {
      const value = Reflect.get(obj, prop, receiver);
      if (typeof value !== 'function') return value;
      return (...args: unknown[]) => {
        if (isRevoked()) throw new Error(`Timed-out best-effort hook cannot call ${label}.${String(prop)}`);
        return (value as (...callArgs: unknown[]) => unknown).apply(obj, args);
      };
    },
  });
}
export async function runBestEffortHook(
  { value: hook, source }: Owned<PoHeadlessHook>,
  context: PoHeadlessExecutionContext,
  signal: AbortSignal | undefined,
  options: HeadlessHostOptions,
  disable: () => void,
  invoke: (context: PoHeadlessExecutionContext) => Promise<{ value: unknown; durationMs: number }>,
) {
  const ms = hook.bestEffortTimeoutMs;
  const budgetMs = typeof ms === 'number' && Number.isFinite(ms) && ms > 0 ? ms : DEFAULT_BEST_EFFORT_TIMEOUT_MS;
  const hookAbort = new AbortController();
  const onParentAbort = () => hookAbort.abort(signal?.reason);
  if (signal) {
    if (signal.aborted) hookAbort.abort(signal.reason);
    else signal.addEventListener('abort', onParentAbort, { once: true });
  }
  let revoked = false;
  const isRevoked = () => revoked;
  const fencedContext: PoHeadlessExecutionContext = {
    ...context,
    signal: hookAbort.signal,
    session: fenceMethodObject(context.session, isRevoked, 'session'),
    client: fenceMethodObject(context.client, isRevoked, 'client'),
  };
  const started = performance.now();
  const dialogBefore = options.dialogWaitMs?.() ?? 0;
  const invocation = invoke(fencedContext);
  const timeoutEffect = Effect.callback<never, PoBoundaryFailure>((resume) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const check = () => {
      const dialogDelta = Math.max(0, (options.dialogWaitMs?.() ?? 0) - dialogBefore);
      const elapsed = Math.max(0, performance.now() - started - dialogDelta);
      if (elapsed >= budgetMs) {
        revoked = true;
        const timeoutError = new Error(
          `Best-effort hook '${hook.name ?? source}' timed out after ${budgetMs}ms on '${hook.event}'; disabled for this session generation.`,
        );
        hookAbort.abort(timeoutError);
        disable();
        resume(Effect.fail(poBoundaryFailure(timeoutError)));
        return;
      }
      timer = setTimeout(check, Math.max(1, Math.ceil(budgetMs - elapsed)));
    };
    timer = setTimeout(check, budgetMs);
    return Effect.sync(() => {
      if (timer !== undefined) clearTimeout(timer);
    });
  });
  try {
    return await runPoBoundaryPromise(
      Effect.raceFirst(Effect.tryPromise({ try: () => invocation, catch: poBoundaryFailure }), timeoutEffect),
    );
  } finally {
    signal?.removeEventListener('abort', onParentAbort);
    if (revoked) {
      void invocation.catch((lateError: unknown) => options.onError?.(lateError, 'hook'));
    }
  }
}
