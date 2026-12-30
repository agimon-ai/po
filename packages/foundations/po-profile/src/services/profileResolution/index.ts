// @scaffold-generated
import type { AgentProfile } from '@agimon-ai/po-config/profiles';
import type { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { defineServiceContract, type PoServerScopeService } from '@agimon-ai/po-core/serverPlugin';
import { Cause, Effect, Exit } from 'effect';

import { PROFILE_INITIAL_OUTCOME_SERVICE } from '../../constants/profileInitialOutcome';
import { ProfileResolutionInterrupted, ProfileRestoreError } from '../../dataTypes/profileResolutionErrors';
import { watchProfileSources } from '../profileSources';
import type { ProfileScope, ProfileSources } from '../profileSources/type';
import type {
  Deadline,
  DeadlineResult,
  InitialProfileOutcome,
  InitialProfileWarning,
  ResolveInitialProfileOptions,
} from './type';

/** One budget for every wait of a resolution. */
export const PROFILE_RESOLUTION_TIMEOUT_MS = 10_000;
const SECONDS = PROFILE_RESOLUTION_TIMEOUT_MS / 1_000;

/** Published on a session context by whoever launches it, or by the session itself when nobody did. */
export const PROFILE_INITIAL_OUTCOME_CONTRACT = defineServiceContract<InitialProfileOutcome>()(
  PROFILE_INITIAL_OUTCOME_SERVICE,
  { scope: 'session', description: 'The initial profile outcome a launcher decided for this session.' },
);

/** The outcome a launcher already decided, or undefined when this session was not launched with one. */
export function readInitialProfileOutcome(
  scope: Pick<PoServerScopeService, 'resolve'>,
): InitialProfileOutcome | undefined {
  return scope.resolve(PROFILE_INITIAL_OUTCOME_CONTRACT);
}

const abortReason = (signal: AbortSignal): Error =>
  signal.reason instanceof Error ? signal.reason : new Error('Profile resolution was aborted');

const isPluginRetiredError = (error: unknown): boolean =>
  typeof error === 'object' &&
  error !== null &&
  '_tag' in error &&
  error._tag === 'PoProtocolError' &&
  'code' in error &&
  error.code === 'reloading' &&
  'reason' in error &&
  error.reason === 'plugin-retired';

/**
 * A single absolute deadline shared by every wait of one resolution.
 *
 * Hooks receive a signal that aborts when the deadline passes, the owner aborts, or the deadline is disposed:
 * work shared with other waiters must keep running when that signal fires. A hook that ignores the signal cannot
 * hold the resolution back, and its late result or failure is dropped.
 */
export function createDeadline(
  owner: AbortSignal,
  timeoutMs: number,
  invocation?: typeof PoInvocation.Service,
  options?: { readonly onTimeoutError?: () => Error },
): Deadline {
  const controller = new AbortController();
  let expired = false;
  type InterruptionOutcome = { readonly kind: 'timeout' } | { readonly kind: 'abort'; readonly error: Error };
  let settledInterruption: InterruptionOutcome | undefined;
  const interruptionListeners = new Set<() => void>();
  const settleInterruption = (next: InterruptionOutcome) => {
    if (settledInterruption) return;
    settledInterruption = next;
    for (const listener of interruptionListeners) listener();
    interruptionListeners.clear();
  };
  const interruption = Effect.callback<DeadlineResult<never>, Error>((resume) => {
    const deliver = () => {
      if (!settledInterruption) return;
      resume(
        settledInterruption.kind === 'timeout'
          ? Effect.succeed({ status: 'timeout' })
          : Effect.fail(settledInterruption.error),
      );
    };
    if (settledInterruption) {
      deliver();
      return;
    }
    interruptionListeners.add(deliver);
    return Effect.sync(() => {
      interruptionListeners.delete(deliver);
    });
  });

  const onOwnerAbort = () => {
    settleInterruption({ kind: 'abort', error: abortReason(owner) });
    controller.abort(owner.reason);
  };
  if (owner.aborted) onOwnerAbort();
  else owner.addEventListener('abort', onOwnerAbort, { once: true });
  const onTimeout = () => {
    expired = true;
    settleInterruption({ kind: 'timeout' });
    controller.abort(options?.onTimeoutError?.() ?? new Error('Profile resolution timed out'));
  };
  if (!invocation) {
    throw new Error('Profile resolution requires an admitted PoInvocation.');
  }
  const interrupted = () => {
    if (controller.signal.aborted) return;
    const error = new ProfileResolutionInterrupted({ message: 'Profile resolution was interrupted' });
    settleInterruption({ kind: 'abort', error });
    controller.abort(error);
  };
  void invocation.runExit(Effect.sleep(timeoutMs), { signal: controller.signal }).then((exit) => {
    if (controller.signal.aborted) return;
    if (Exit.isSuccess(exit)) onTimeout();
    else interrupted();
  }, interrupted);

  return {
    signal: controller.signal,
    async within<T>(start: (signal: AbortSignal) => Promise<T> | T): Promise<DeadlineResult<T>> {
      if (owner.aborted) throw abortReason(owner);
      if (expired) return { status: 'timeout' };
      if (controller.signal.aborted) throw abortReason(controller.signal);
      let work: Promise<T>;
      try {
        work = Promise.resolve(start(controller.signal));
      } catch (cause) {
        return { status: 'failed', cause };
      }
      const finished = Effect.tryPromise({
        try: () => work,
        catch: (cause): DeadlineResult<T> => ({ status: 'failed', cause }),
      }).pipe(
        Effect.map((value): DeadlineResult<T> => ({ status: 'done', value })),
        Effect.catch((failed) => Effect.succeed(failed)),
      );
      const raced = Effect.raceFirst(finished, interruption);
      const exit = await invocation.runExit(raced, { signal: owner });
      if (Exit.isSuccess(exit)) return exit.value;
      if (owner.aborted) throw abortReason(owner);
      if (controller.signal.aborted && settledInterruption?.kind === 'abort') throw settledInterruption.error;
      const cause = Cause.squash(exit.cause);
      if (isPluginRetiredError(cause)) {
        interrupted();
        throw settledInterruption?.kind === 'abort'
          ? settledInterruption.error
          : new ProfileResolutionInterrupted({ message: 'Profile resolution was interrupted' });
      }
      throw cause;
    },
    dispose() {
      owner.removeEventListener('abort', onOwnerAbort);
      if (!controller.signal.aborted) controller.abort(new Error('Profile resolution finished'));
    },
  };
}

// Keep the full readiness result for missing profiles, but let a published
// candidate proceed without waiting for unrelated catalogs to finish.
async function waitForCandidate(
  sources: Pick<ProfileSources, 'list' | 'ready' | 'onChange'>,
  scope: ProfileScope | undefined,
  signal: AbortSignal,
  name: string,
  invocation?: typeof PoInvocation.Service,
) {
  let check: () => void = () => undefined;
  const found = Effect.callback<void>((resume) => {
    let settled = false;
    const resolve = () => {
      if (settled) return;
      settled = true;
      resume(Effect.void);
    };
    check = () => {
      if (!signal.aborted && sources.list(scope).some((profile) => profile.name === name)) resolve();
    };
    const stop = sources.onChange?.(check);
    const finish = () => resolve();
    signal.addEventListener('abort', finish, { once: true });
    check();
    return Effect.sync(() => {
      settled = true;
      signal.removeEventListener('abort', finish);
      stop?.();
    });
  });
  const ready = Effect.tryPromise(() => sources.ready(scope, signal, () => check()));
  if (!invocation) {
    throw new Error('Profile resolution requires an admitted PoInvocation.');
  }
  const program = Effect.raceFirst(ready, found);
  const exit = await invocation.runExit(program, { signal });
  if (Exit.isSuccess(exit)) return;
  throw Cause.squash(exit.cause);
}

/** Waits once for source readiness, without discarding profiles that already loaded. */
export async function waitForSources(
  sources: ProfileSources | undefined,
  scope: ProfileScope | undefined,
  signal: AbortSignal,
  timeoutMs: number,
  invocation?: typeof PoInvocation.Service,
): Promise<'done' | 'timeout' | 'failed'> {
  signal.throwIfAborted();
  if (sources === undefined) return 'done';
  const deadline = createDeadline(signal, timeoutMs, invocation);
  try {
    const waited = await deadline.within((waitSignal) => sources.ready(scope, waitSignal));
    if (waited.status === 'done' && sources.isScopeReady?.(scope) === false) return 'failed';
    return waited.status;
  } finally {
    deadline.dispose();
  }
}
const names = (
  files: readonly AgentProfile[],
  sources: Pick<ProfileSources, 'list'> | undefined,
  scope: ProfileScope | undefined,
) => new Set([...files.map(({ name }) => name), ...(sources?.list(scope).map(({ name }) => name) ?? [])]);

/**
 * Decides which profile a session starts with, once.
 *
 * Resolves a name that is already listed at once. Waits for sources to become ready only when a requested name
 * is missing, and consults a source default only when nothing was requested in a known workspace; a default its
 * catalog does not list yet waits for readiness too. Every wait shares one deadline. A name that never arrives, a source that fails and a default that is not in the
 * workspace catalog give a session with no profile and one warning unless the saved identity is required.
 */
export async function resolveInitialProfile(
  files: readonly AgentProfile[],
  sources:
    | Pick<ProfileSources, 'list' | 'ready' | 'defaultProfile' | 'isScopeReady' | 'onChange' | 'watchReady'>
    | undefined,
  options: ResolveInitialProfileOptions,
): Promise<InitialProfileOutcome> {
  options.signal.throwIfAborted();
  const { intent, scope } = options;
  const workspaceId = scope?.workspaceId;
  const base: InitialProfileOutcome = {
    intent,
    ...(options.required && intent.kind === 'named' ? { required: true } : {}),
    ...(workspaceId === undefined ? {} : { workspaceId }),
  };
  if (intent.kind === 'none') return base;

  // Created by the first wait, so a profile that is already listed costs no timer.
  let ownedDeadline: Deadline | undefined;
  const within = <T>(start: (signal: AbortSignal) => Promise<T> | T): Promise<DeadlineResult<T>> =>
    (
      options.deadline ??
      (ownedDeadline ??= createDeadline(
        options.signal,
        options.timeoutMs ?? PROFILE_RESOLUTION_TIMEOUT_MS,
        options.invocation,
      ))
    ).within(start);
  const warn = (warning: InitialProfileWarning): InitialProfileOutcome => {
    if (base.required) throw new ProfileRestoreError({ code: warning.code });
    return { ...base, warning };
  };
  try {
    if (intent.kind === 'named') {
      const requested = intent.name;
      if (names(files, sources, scope).has(requested)) return { ...base, resolvedProfile: requested };
      if (options.waitForProfile) {
        let stop: (() => void) | undefined;
        let active = true;
        try {
          const waited = await within(async (signal) => {
            const waitEffect = Effect.callback<void, Error>((resume) => {
              if (!sources) return;
              let settled = false;
              const check = () => {
                if (settled || !active || signal.aborted) return;
                try {
                  if (names(files, sources, scope).has(requested)) {
                    settled = true;
                    resume(Effect.void);
                  }
                } catch (error) {
                  settled = true;
                  resume(
                    Effect.fail(new Cause.UnknownError(error, error instanceof Error ? error.message : String(error))),
                  );
                }
              };
              stop = watchProfileSources(sources, scope, signal, check);
              check();
              return Effect.sync(() => {
                settled = true;
                stop?.();
                stop = undefined;
              });
            });
            if (!options.invocation) {
              throw new Error('Profile resolution requires an admitted PoInvocation.');
            }
            const exit = await options.invocation.runExit(waitEffect, { signal });
            if (Exit.isSuccess(exit)) return;
            throw Cause.squash(exit.cause);
          });
          options.signal.throwIfAborted();
          if (waited.status === 'done') return { ...base, resolvedProfile: requested };
          return warn({ code: waited.status === 'timeout' ? 'timeout' : 'source-failed', requested });
        } finally {
          active = false;
          stop?.();
        }
      }
      if (sources === undefined) return warn({ code: 'missing', requested });
      const waited = await within((signal) => waitForCandidate(sources, scope, signal, requested, options.invocation));
      const waitedStatus =
        waited.status === 'done' && sources.isScopeReady?.(scope) === false ? 'failed' : waited.status;
      // A usable profile wins over a source that failed or ran out of time.
      if (names(files, sources, scope).has(requested)) return { ...base, resolvedProfile: requested };
      if (waitedStatus === 'timeout') return warn({ code: 'timeout', requested });
      return warn({ code: waitedStatus === 'failed' ? 'source-failed' : 'missing', requested });
    }
    if (workspaceId === undefined || sources === undefined) return base;
    const waited = await within((signal) => sources.defaultProfile(scope, signal));
    if (waited.status === 'timeout') return warn({ code: 'timeout' });
    if (waited.status === 'failed') return warn({ code: 'source-failed' });
    const chosen = waited.value;
    if (chosen === undefined) return base;
    if (names(files, sources, scope).has(chosen)) return { ...base, resolvedProfile: chosen };
    // A source may name its default before its catalog is published: wait for the sources before ruling it out.
    const settled = await within((signal) => waitForCandidate(sources, scope, signal, chosen, options.invocation));
    const settledStatus =
      settled.status === 'done' && sources.isScopeReady?.(scope) === false ? 'failed' : settled.status;
    if (names(files, sources, scope).has(chosen)) return { ...base, resolvedProfile: chosen };
    if (settledStatus === 'timeout') return warn({ code: 'timeout', requested: chosen });
    if (settledStatus === 'failed') return warn({ code: 'source-failed', requested: chosen });
    return warn({ code: 'invalid-default', requested: chosen });
  } finally {
    ownedDeadline?.dispose();
  }
}

/** The one-line notice for a session that started without the profile it was meant to have. Names only. */
export function profileWarningText(warning: InitialProfileWarning): string {
  const { code, requested } = warning;
  const subject = requested === undefined ? 'The workspace default profile' : `Profile "${requested}"`;
  const outcome = 'so this session started without a profile.';
  if (code === 'timeout') return `${subject} was not ready within ${SECONDS} seconds, ${outcome}`;
  if (code === 'source-failed') return `${subject} could not be loaded because its source failed, ${outcome}`;
  if (code === 'invalid-default') return `The default profile "${requested}" is not available, ${outcome}`;
  return `${subject} is not available, ${outcome}`;
}
