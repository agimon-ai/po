import { Effect } from 'effect';

import type { TranscriptPage, TranscriptPageRequest } from '../../../../schemas/sessionProtocol';
import { generationContext } from '../../../../server/generationGate';
import { runWithHostTelemetry } from '../../../../services/hostTelemetry';
import type {
  PoChildSessionEvent,
  PoChildSessionHandle,
  PoChildSessionRequest,
  PoChildSessionRuntime,
  PoChildSessionRuntimeFactory,
  PoChildSessionService,
  PoChildSessionState,
  PoChildSessionUsage,
  PoChildSessionConfig,
  PoStoredChildRun,
} from '../../types/childSession';

/** How a run ended, kept with its stored record once it is reported. */
export interface PoChildRunOutcome {
  readonly state: Extract<PoChildSessionState, 'completed' | 'failed' | 'stopped'>;
  /** The run's final answer or failure, as its launcher heard it. */
  readonly message?: string;
  readonly endedAt?: number;
}

export interface PoChildSessionServiceDependencies {
  readonly warnChild?: (message: string, error: unknown) => void;
  readonly now: () => number;
  /** When the host owns transcript access, no lane reader needs to outlive the lane. */
  readonly transcriptReader?: (runId: string) => Promise<PoChildSessionRuntime['readTranscriptPage']>;
  /** The host's stored runs, for re-attaching them after a restart. */
  readonly store?: {
    stored(): Promise<readonly PoStoredChildRun[]>;
    /** Point lookup in the host's current run index, without listing every receipt again. */
    request?(runId: string): Promise<PoStoredChildRun['request'] | undefined>;
    markReported(runId: string, outcome?: PoChildRunOutcome): Promise<void>;
    /** A reported run's request, while the host still keeps it for a resume. */
    resumable?(runId: string): Promise<PoStoredChildRun['request'] | undefined>;
  };
}

/** A handle and the shutdown path that leaves its run unfinished, so it resumes after a restart. */
interface OwnedChildHandle {
  readonly handle: PoChildSessionHandle;
  detach(): Promise<void>;
}

/**
 * Owns lifecycle for runtimes created by a direct host adapter.
 *
 * The factory is the host boundary: it must construct the direct harness, apply
 * history ownership, and return only after child extensions are composed.
 */
export function createPoChildSessionService(
  factory: PoChildSessionRuntimeFactory,
  dependencies: PoChildSessionServiceDependencies,
): PoChildSessionService {
  const handles = new Map<string, OwnedChildHandle>();
  const outcomes = new Map<string, PoChildRunOutcome>();
  const transcriptReaders = new Map<
    string,
    (request: Omit<TranscriptPageRequest, 'threadId'>, signal?: AbortSignal) => Promise<TranscriptPage>
  >();
  const claimedRunIds = new Set<string>();
  const starting = new Set<Promise<PoChildSessionHandle>>();
  const cleanupFailures: unknown[] = [];
  let closed = false;
  let closePromise: Promise<void> | undefined;

  const release = (runId: string): void => {
    handles.delete(runId);
    if (!dependencies.transcriptReader && !transcriptReaders.has(runId)) claimedRunIds.delete(runId);
  };
  const recordCleanupFailure = (error: unknown): void => {
    cleanupFailures.push(error);
  };
  const store = dependencies.store;

  const service: PoChildSessionService = {
    start(request, signal) {
      const caller = generationContext.current();
      if (caller?.kind === 'request' && !caller.scope.active)
        return Promise.reject(new Error('The submitting request is no longer active.'));
      if (closed) return Promise.reject(new Error('The Po child-session service is closed.'));
      // A resumed run reuses its ID once its previous lane has finished.
      const resuming = request.source.kind === 'resume' && !handles.has(request.runId);
      if (claimedRunIds.has(request.runId) && !resuming)
        return Promise.reject(new Error(`Child run '${request.runId}' already exists.`));
      claimedRunIds.add(request.runId);

      // A child owns its provider leases, even when its parent awaits the result inline.
      const pending = generationContext.run(undefined, async (): Promise<PoChildSessionHandle> => {
        try {
          signal?.throwIfAborted();
          const runtime = await factory(request, signal);
          if (closed || signal?.aborted) {
            try {
              await runtime.dispose();
            } catch (error) {
              recordCleanupFailure(error);
              throw error;
            }
            throw cancelled(signal?.reason);
          }
          if (!dependencies.transcriptReader && runtime.readTranscriptPage)
            transcriptReaders.set(request.runId, runtime.readTranscriptPage.bind(runtime));
          const owned = createHandle(
            runtime,
            dependencies,
            request,
            (outcome) => {
              if (outcome) outcomes.set(request.runId, outcome);
              release(request.runId);
            },
            recordCleanupFailure,
          );
          const handle = owned.handle;
          if (!isTerminal(handle.state())) handles.set(request.runId, owned);
          return handle;
        } catch (error) {
          transcriptReaders.delete(request.runId);
          claimedRunIds.delete(request.runId);
          throw error;
        }
      });
      starting.add(pending);
      void pending.then(
        () => starting.delete(pending),
        () => starting.delete(pending),
      );
      return pending;
    },
    get: (runId) => handles.get(runId)?.handle,
    async readTranscriptPage(runId, request, signal) {
      if (closed) throw new Error('The Po child-session service is closed.');
      signal?.throwIfAborted();
      const reader = dependencies.transcriptReader
        ? await dependencies.transcriptReader(runId)
        : transcriptReaders.get(runId);
      signal?.throwIfAborted();
      if (!reader) throw new Error(`Child run '${runId}' has no readable transcript.`);
      const page = await reader(request, signal);
      signal?.throwIfAborted();
      return page;
    },
    ...(store
      ? {
          stored: () => store.stored(),
          async restore(runId, live) {
            const active = handles.get(runId);
            if (active) return active.handle;
            const request = store.request
              ? await store.request(runId)
              : (await store.stored()).find((stored) => stored.request.runId === runId)?.request;
            const attached = handles.get(runId);
            if (attached) return attached.handle;
            if (!request || request.runId !== runId) throw new Error(`No stored child run matches '${runId}'.`);
            // The host recognises a stored run ID and re-attaches its conversation instead of creating one.
            return service.start({
              ...request,
              source: { kind: 'fresh' },
              environment: {},
              ...(live?.intercom ? { intercom: live.intercom } : {}),
            });
          },
          async markReported(runId: string) {
            await store.markReported(runId, outcomes.get(runId));
            outcomes.delete(runId);
          },
          ...(store.resumable
            ? {
                async resume(runId, input, live) {
                  if (handles.has(runId)) throw new Error(`Child run '${runId}' is still active; steer it instead.`);
                  const stored = await store.resumable!(runId);
                  if (!stored)
                    throw new Error(`Child run '${runId}' cannot resume: it is not a finished run this session keeps.`);
                  const { sender: _sender, ...request } = stored;
                  return service.start({
                    ...request,
                    ...(live?.meta ? { meta: live.meta } : {}),
                    ...(typeof input === 'string' ? { task: input } : { task: input.text, sender: input.sender }),
                    source: { kind: 'resume' },
                    environment: {},
                    ...(live?.intercom ? { intercom: live.intercom } : {}),
                  });
                },
              }
            : {}),
        }
      : {}),
    close() {
      closePromise ??= (async () => {
        if (closed) return;
        closed = true;
        await Promise.allSettled(starting);
        // Shutdown is not an outcome: a running child detaches without reporting and resumes after a restart.
        const active = [...handles.values()];
        await Promise.allSettled(active.map((owned) => owned.detach()));
        const failures = [...cleanupFailures];
        handles.clear();
        transcriptReaders.clear();
        claimedRunIds.clear();
        outcomes.clear();
        if (failures.length) throw new AggregateError(failures, 'Po child-session shutdown failed.');
      })();
      return closePromise;
    },
  };
  return service;
}

function isTerminal(state: PoChildSessionState): boolean {
  return state === 'completed' || state === 'failed' || state === 'stopped';
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : typeof error === 'string' ? error : 'Unknown cleanup failure';
}

/** An abort reason as an Error: the reason itself when it is one, so an AbortError keeps its name. */
function cancelled(reason: unknown): Error {
  return reason instanceof Error ? reason : new Error('Child session startup was cancelled.', { cause: reason });
}

/** Observers must not fault child ownership, so a failing one is reported and the run goes on. */
function reportObserverFailure(dependencies: PoChildSessionServiceDependencies, error: unknown): void {
  if (dependencies.warnChild) return dependencies.warnChild('A child-session observer failed.', error);
  runWithHostTelemetry(undefined, Effect.logWarning('A child-session observer failed.', error));
}

function createHandle(
  initialRuntime: PoChildSessionRuntime,
  dependencies: PoChildSessionServiceDependencies,
  request: PoChildSessionRequest,
  onTerminal: (outcome?: PoChildRunOutcome) => void,
  onCleanupFailure: (error: unknown) => void,
): OwnedChildHandle {
  let runtime: PoChildSessionRuntime | undefined = initialRuntime;
  let state: PoChildSessionState = 'starting';
  let disposed = false;
  let lastEvent: PoChildSessionEvent | undefined;
  let finishPromise: Promise<void> | undefined;
  let stopPromise: Promise<void> | undefined;
  let cleanupPromise: Promise<void> | undefined;
  const listeners = new Set<(event: PoChildSessionEvent) => void>();
  const usageRows = new Set<string>();
  const toolCalls = new Set<string>();
  let cost: number | undefined;
  let tokens: number | undefined;
  let config: { model?: string; thinking?: string } = {};

  const emit = (next: PoChildSessionState, message?: string): void => {
    state = next;
    const event: PoChildSessionEvent = {
      runId: request.runId,
      state: next,
      timestamp: dependencies.now(),
      ...(message ? { message } : {}),
      ...(cost === undefined ? {} : { cost }),
      ...(tokens === undefined ? {} : { tokens }),
      ...(toolCalls.size === 0 ? {} : { toolCount: toolCalls.size }),
      ...config,
    };
    lastEvent = event;
    for (const listener of Array.from(listeners)) {
      try {
        listener(event);
      } catch (error) {
        reportObserverFailure(dependencies, error);
      }
    }
  };

  const onUsage = (usage: PoChildSessionUsage): void => {
    if (usageRows.has(usage.rowId) || !Number.isFinite(usage.cost)) return;
    usageRows.add(usage.rowId);
    cost = (cost ?? 0) + usage.cost;
    if (usage.tokens !== undefined && Number.isFinite(usage.tokens)) tokens = (tokens ?? 0) + usage.tokens;
    if (!isTerminal(state)) emit('running');
  };
  const onConfig = (next: PoChildSessionConfig): void => {
    config = {
      ...config,
      ...(next.model ? { model: next.model } : {}),
      ...(next.thinking ? { thinking: next.thinking } : {}),
    };
    if (!isTerminal(state)) emit('running');
  };
  const onToolStart = (toolCallId: string): void => {
    if (toolCalls.has(toolCallId)) return;
    toolCalls.add(toolCallId);
    if (!isTerminal(state)) emit('running');
  };

  const cleanup = (): Promise<void> => {
    cleanupPromise ??= (async () => {
      try {
        await runtime!.dispose();
      } finally {
        runtime = undefined;
        for (const stop of unsubscribe.splice(0)) stop?.();
      }
    })();
    return cleanupPromise;
  };

  const finish = (
    next: Extract<PoChildSessionState, 'completed' | 'failed' | 'stopped'>,
    message?: string,
  ): Promise<void> => {
    finishPromise ??= (async () => {
      let cleanupFailure: unknown;
      try {
        await cleanup();
      } catch (error) {
        cleanupFailure = error;
        onCleanupFailure(error);
      }
      const outcome: PoChildRunOutcome =
        cleanupFailure === undefined
          ? { state: next, endedAt: dependencies.now(), ...(message ? { message } : {}) }
          : { state: 'failed', endedAt: dependencies.now() };
      disposed = true;
      // Observers may synchronously acknowledge completion, so publish the stored outcome first.
      onTerminal(outcome);
      if (cleanupFailure === undefined) {
        emit(next, message);
      } else {
        const detail = errorMessage(cleanupFailure);
        emit('failed', `Child session cleanup failed: ${detail}`);
      }
      listeners.clear();
      if (cleanupFailure !== undefined) throw cleanupFailure;
    })();
    return finishPromise;
  };

  const handle: PoChildSessionHandle = {
    runId: request.runId,
    state: () => state,
    subscribe(listener) {
      if (disposed || isTerminal(state)) {
        if (lastEvent) {
          try {
            listener(lastEvent);
          } catch (error) {
            reportObserverFailure(dependencies, error);
          }
        }
        return () => false;
      }
      listeners.add(listener);
      if (lastEvent) {
        try {
          listener(lastEvent);
        } catch (error) {
          reportObserverFailure(dependencies, error);
        }
      }
      return () => listeners.delete(listener);
    },
    async steer(message, steerSignal) {
      if (disposed || finishPromise) throw new Error(`Child run '${request.runId}' is no longer active.`);
      steerSignal?.throwIfAborted();
      await runtime!.steer(message);
      steerSignal?.throwIfAborted();
    },
    stop(reason) {
      stopPromise ??= (async () => {
        if (finishPromise) return finishPromise;
        let abortFailure: unknown;
        try {
          await runtime!.abort();
        } catch (error) {
          abortFailure = error;
        }
        let finishFailure: unknown;
        try {
          await finish('stopped', reason ?? 'Child session stopped.');
        } catch (error) {
          finishFailure = error;
        }
        if (abortFailure !== undefined && finishFailure !== undefined)
          throw new AggregateError([abortFailure, finishFailure], 'Stopping the child session failed.');
        if (abortFailure !== undefined) throw abortFailure;
        if (finishFailure !== undefined) throw finishFailure;
      })();
      return stopPromise;
    },
    dispose: () => finish('stopped', 'Child session disposed.'),
  };
  // Releases the runtime without a terminal event; a later prompt settlement finds the run finished and stays silent.
  const detach = (): Promise<void> => {
    finishPromise ??= (async () => {
      disposed = true;
      listeners.clear();
      try {
        await cleanup();
      } catch (error) {
        onCleanupFailure(error);
      } finally {
        onTerminal();
      }
    })();
    return finishPromise.catch(() => undefined);
  };

  const unsubscribe = [runtime.onUsage?.(onUsage), runtime.onConfig?.(onConfig), runtime.onToolStart?.(onToolStart)];
  emit('running');
  // A stop settles the prompt as aborted; the stop then reports the run as stopped, not as its prompt ended.
  void Promise.resolve()
    .then(() => runtime?.prompt(request.sender ? { text: request.task, sender: request.sender } : request.task))
    .then(
      (message) =>
        stopPromise
          ? undefined
          : finish('completed', typeof message === 'string' ? message : undefined).catch(() => undefined),
      (error: unknown) =>
        stopPromise
          ? undefined
          : // A restored run whose input was aborted before the restart ends as stopped, not failed.
            finish(
              isAbortError(error) ? 'stopped' : 'failed',
              error instanceof Error ? error.message : String(error),
            ).catch(() => undefined),
    );
  return { handle, detach };
}

export type { PoChildSessionRuntime } from '../../types/childSession';
