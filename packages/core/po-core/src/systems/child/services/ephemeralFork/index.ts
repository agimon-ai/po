import type { EntryId } from '@agimon-ai/po-agent';
import { Effect } from 'effect';

import type { PoBoundaryFailure } from '../../../../dataTypes/effectBoundaryErrors';
import { poBoundaryFailure, runPoBoundaryPromise } from '../../../../schemas/effectBoundary';
import { runWithHostTelemetry } from '../../../../services/hostTelemetry';
import type { EphemeralFork, EphemeralForkUsage, ForkContinuation, ForkResult } from '../../types/ephemeralFork';
import type { EphemeralForkGateOptions } from './type';
import { sanitizeEphemeralForkUsage } from './usage';

export type { EphemeralForkDriver, EphemeralForkGateOptions, ForkLaneActivity, ForkObservedAssistant } from './type';

export const DEFAULT_EPHEMERAL_FORK_MAX_TURNS = 12;
export const DEFAULT_EPHEMERAL_FORK_TIMEOUT_MS = 120_000;
export const DEFAULT_EPHEMERAL_FORK_MAX_IDLE_CONTINUATIONS = 5;

function toAbortError(reason?: unknown): Error {
  const message =
    reason instanceof Error
      ? reason.message
      : typeof reason === 'string' && reason.length > 0
        ? reason
        : 'Ephemeral fork aborted';
  const error = new Error(message);
  error.name = 'AbortError';
  return error;
}

function isAbortLike(error: unknown): boolean {
  return error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError');
}

function errorMessageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(toAbortError(signal.reason));
  return runPoBoundaryPromise(
    Effect.raceFirst(
      Effect.callback<T, PoBoundaryFailure>((resume) => {
        const onAbort = () => resume(Effect.fail(poBoundaryFailure(toAbortError(signal.reason))));
        signal.addEventListener('abort', onAbort, { once: true });
        return Effect.sync(() => signal.removeEventListener('abort', onAbort));
      }),
      Effect.tryPromise({ try: () => promise, catch: poBoundaryFailure }),
    ),
  );
}

/**
 * Wraps a private `EphemeralForkDriver` with the generic pre-disposal continuation gate:
 * - tracks the latest accepted private input boundary so inherited parent answers never qualify,
 * - waits for genuine private lane idle and ignores tool-only assistant turns,
 * - serializes `onIdle` callbacks and rechecks generation/authority/budgets after every await,
 * - deduplicates `requestId`s for prompt, steer, and followUp submissions,
 * - shares turn and wall-clock budgets across the initial prompt and all continuations,
 * - disposes the private runtime, timers, and listeners idempotently in `finally`.
 */
export function createEphemeralFork(options: EphemeralForkGateOptions): EphemeralFork {
  const maxTurns = Math.max(1, Math.floor(options.maxTurns ?? DEFAULT_EPHEMERAL_FORK_MAX_TURNS));
  const timeoutMs = Math.max(1, Math.floor(options.timeoutMs ?? DEFAULT_EPHEMERAL_FORK_TIMEOUT_MS));
  const maxIdleContinuations = Math.max(
    1,
    Math.floor(options.maxIdleContinuations ?? DEFAULT_EPHEMERAL_FORK_MAX_IDLE_CONTINUATIONS),
  );
  const now = options.now ?? (() => Date.now());
  const { driver, forkAt } = options;

  const seenRequestIds = new Set<string>();
  const runAbort = new AbortController();

  let running = false;
  let aborted = false;
  let timedOut = false;
  let disposed = false;
  let disposePromise: Promise<void> | undefined;
  let generation = 0;
  let inputBoundary: EntryId = forkAt;
  let externalSignalCleanup: (() => void) | undefined;

  const reportDriverAbortFailure = (trigger: 'external abort' | 'abort' | 'timeout'): void =>
    runWithHostTelemetry(
      options.hostTelemetry,
      Effect.logWarning(`Ephemeral fork driver abort failed during ${trigger}.`),
    );

  const attachExternalAbort = () => {
    const signal = options.signal;
    if (!signal || externalSignalCleanup) return;
    if (signal.aborted) {
      aborted = true;
      runAbort.abort(toAbortError(signal.reason));
      return;
    }
    const onAbort = () => {
      aborted = true;
      generation++;
      runAbort.abort(toAbortError(signal.reason));
      void driver.abort().catch(() => reportDriverAbortFailure('external abort'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    externalSignalCleanup = () => signal.removeEventListener('abort', onAbort);
  };

  const checkAuthorized = async (): Promise<boolean> => {
    if (!options.isAuthorized) return true;
    try {
      return Boolean(await options.isAuthorized());
    } catch {
      return false;
    }
  };

  const dispose = (): Promise<void> => {
    if (disposePromise) return disposePromise;
    disposed = true;
    generation++;
    externalSignalCleanup?.();
    externalSignalCleanup = undefined;
    if (!runAbort.signal.aborted) runAbort.abort(toAbortError('Ephemeral fork disposed'));
    disposePromise = (async () => {
      try {
        await driver.dispose();
      } finally {
        options.onDispose?.();
      }
    })();
    return disposePromise;
  };

  const abort = async (): Promise<void> => {
    if (disposed) return;
    aborted = true;
    generation++;
    if (!runAbort.signal.aborted) runAbort.abort(toAbortError('Ephemeral fork aborted'));
    await driver.abort().catch(() => reportDriverAbortFailure('abort'));
  };

  const submitDeduplicated = async (
    text: string,
    mode: 'prompt' | 'steer' | 'followUp',
    requestId: string,
  ): Promise<EntryId | undefined> => {
    if (disposed || aborted || timedOut || options.signal?.aborted) return undefined;
    if (!requestId) throw new Error('Ephemeral fork requestId must be non-empty');
    if (seenRequestIds.has(requestId)) return undefined;
    seenRequestIds.add(requestId);
    const acceptedAt = await driver.submit(text, mode, requestId);
    if (mode !== 'steer' && acceptedAt > inputBoundary) inputBoundary = acceptedAt;
    return acceptedAt;
  };

  attachExternalAbort();

  return {
    forkAt,
    async run<T>(
      prompt: string,
      onIdle: (state: import('../../types/ephemeralFork').ForkIdleState) => Promise<ForkContinuation<T>>,
    ): Promise<ForkResult<T>> {
      if (running) throw new Error('EphemeralFork.run() may only be called once per fork instance');
      running = true;
      const startedAt = now();
      const deadline = startedAt + timeoutMs;
      let turnCount = 0;
      let idleCount = 0;
      const countedEntryIds = new Set<EntryId>();
      const startGeneration = generation;

      const elapsed = () => Math.max(0, now() - startedAt);
      const remainingMs = () => Math.max(0, deadline - now());
      const readUsage = (): EphemeralForkUsage | undefined => {
        if (!driver.usage) return undefined;
        try {
          return sanitizeEphemeralForkUsage(driver.usage());
        } catch {
          return undefined;
        }
      };
      const terminal = (
        status: 'aborted' | 'timeout' | 'turn_limit' | 'error' | 'discarded',
        reason: string,
        error?: unknown,
      ): ForkResult<T> =>
        status === 'discarded'
          ? { status, reason, forkAt, turnCount, elapsedMs: elapsed() }
          : { status, reason, ...(error === undefined ? {} : { error }), forkAt, turnCount, elapsedMs: elapsed() };

      const checkStale = (): ForkResult<T> | undefined => {
        if (timedOut || now() >= deadline) return terminal('timeout', 'Ephemeral fork timed out');
        if (aborted || disposed || options.signal?.aborted || generation !== startGeneration)
          return terminal('aborted', 'Ephemeral fork aborted');
        return undefined;
      };

      const timeoutHandle = setTimeout(() => {
        timedOut = true;
        generation++;
        if (!runAbort.signal.aborted) runAbort.abort(toAbortError('Ephemeral fork timed out'));
        void driver.abort().catch(() => reportDriverAbortFailure('timeout'));
      }, timeoutMs);

      const execute = async (): Promise<ForkResult<T>> => {
        const preflight = checkStale();
        if (preflight) return preflight;
        if (!(await checkAuthorized())) return terminal('aborted', 'Ephemeral fork authority revoked');

        const initialAccepted = await raceWithAbort(
          submitDeduplicated(prompt, 'prompt', `ephemeral-fork:prompt:${forkAt}`),
          runAbort.signal,
        );
        if (initialAccepted === undefined) {
          return checkStale() ?? terminal('aborted', 'Initial ephemeral fork prompt was not accepted');
        }
        // Only assistant messages strictly after the accepted private prompt qualify.
        const runFloorEntryId = initialAccepted;
        inputBoundary = initialAccepted;

        while (true) {
          const staleBeforeWait = checkStale();
          if (staleBeforeWait) return staleBeforeWait;

          await raceWithAbort(driver.waitForIdle(runAbort.signal), runAbort.signal);

          const staleAfterWait = checkStale();
          if (staleAfterWait) return staleAfterWait;
          if (!(await checkAuthorized())) return terminal('aborted', 'Ephemeral fork authority revoked');

          const activity = await raceWithAbort(driver.activity(), runAbort.signal);
          const staleAfterActivity = checkStale();
          if (staleAfterActivity) return staleAfterActivity;

          // If new queued messages or generation resumed before we evaluated, wait for genuine idle again.
          if (!activity.isIdle || activity.hasPendingMessages) continue;

          const allRunMessages = await raceWithAbort(
            driver.readAssistantMessagesAfter(runFloorEntryId),
            runAbort.signal,
          );
          const staleAfterRead = checkStale();
          if (staleAfterRead) return staleAfterRead;

          for (const message of allRunMessages) {
            if (!countedEntryIds.has(message.entryId)) {
              countedEntryIds.add(message.entryId);
              turnCount++;
            }
          }

          // Inspect messages strictly after the latest accepted input boundary (prompt or follow-up).
          const boundaryMessages = allRunMessages.filter((message) => message.entryId > inputBoundary);
          const latest = boundaryMessages.at(-1);

          // Ignore tool-only intermediate turns (even with narration text) that did not stop with an error.
          const isToolOnlyTurn = latest !== undefined && latest.hasToolCalls && latest.stopReason !== 'error';
          if (!latest || isToolOnlyTurn) {
            if (turnCount >= maxTurns) return terminal('turn_limit', `Ephemeral fork exceeded maxTurns (${maxTurns})`);
            // If we have no qualifying response after going genuinely idle with nothing queued, surface undefined to onIdle
            // so the caller can decide whether to followUp or discard instead of hanging forever.
          } else if (latest.stopReason === 'error') {
            return terminal('error', latest.errorMessage || 'Provider returned an error stop reason');
          }

          if (turnCount > maxTurns) {
            return terminal('turn_limit', `Ephemeral fork exceeded maxTurns (${maxTurns})`);
          }

          const newestText =
            boundaryMessages
              .toReversed()
              .find(
                (message) =>
                  message.text.trim().length > 0 && (!message.hasToolCalls || message.stopReason === 'error'),
              )
              ?.text.trim() || undefined;

          idleCount++;
          const idleUsage = readUsage();
          const continuation = await onIdle({
            assistantText: newestText,
            turnCount,
            idleCount,
            elapsedMs: elapsed(),
            remainingTurns: Math.max(0, maxTurns - turnCount),
            remainingMs: remainingMs(),
            latestEntryId: latest?.entryId,
            stopReason: latest?.stopReason,
            errorMessage: latest?.errorMessage,
            ...(idleUsage === undefined ? {} : { usage: idleUsage }),
          });

          // Recheck generation, abort, timeout, and authority after the async onIdle callback.
          const staleAfterIdle = checkStale();
          if (staleAfterIdle) return staleAfterIdle;
          if (!(await checkAuthorized())) return terminal('aborted', 'Ephemeral fork authority revoked');

          if (continuation.kind === 'complete') {
            return {
              status: 'completed',
              value: continuation.value,
              forkAt,
              turnCount,
              elapsedMs: elapsed(),
              ...(newestText === undefined ? {} : { assistantText: newestText }),
            };
          }

          if (continuation.kind === 'discard') {
            return terminal('discarded', continuation.reason);
          }

          // continuation.kind === 'followUp'
          if (turnCount >= maxTurns) {
            return terminal('turn_limit', `Ephemeral fork exceeded maxTurns (${maxTurns})`);
          }
          if (idleCount >= maxIdleContinuations) {
            return terminal('turn_limit', `Ephemeral fork exceeded maxIdleContinuations (${maxIdleContinuations})`);
          }

          const acceptedFollowUp = await raceWithAbort(
            submitDeduplicated(continuation.text, 'followUp', continuation.requestId),
            runAbort.signal,
          );
          if (acceptedFollowUp === undefined) {
            const stale = checkStale();
            if (stale) return stale;
            // Duplicate requestId: refuse infinite loop by stopping with a discard.
            return terminal('discarded', `Duplicate followUp requestId: ${continuation.requestId}`);
          }
        }
      };

      let result: ForkResult<T>;
      try {
        result = await execute();
      } catch (error) {
        if (timedOut || now() >= deadline) result = terminal('timeout', 'Ephemeral fork timed out', error);
        else if (aborted || disposed || options.signal?.aborted || isAbortLike(error)) {
          result = terminal('aborted', errorMessageOf(error), error);
        } else {
          result = terminal('error', errorMessageOf(error), error);
        }
      } finally {
        clearTimeout(timeoutHandle);
        await dispose();
      }
      const usage = readUsage();
      return usage ? { ...result, usage } : result;
    },
    async steer(text: string, requestId: string): Promise<void> {
      if (disposed || aborted || timedOut || options.signal?.aborted) return;
      if (!(await checkAuthorized())) return;
      await submitDeduplicated(text, 'steer', requestId);
    },
    async followUp(text: string, requestId: string): Promise<void> {
      if (disposed || aborted || timedOut || options.signal?.aborted) return;
      if (!(await checkAuthorized())) return;
      await submitDeduplicated(text, 'followUp', requestId);
    },
    abort,
    dispose,
  };
}
