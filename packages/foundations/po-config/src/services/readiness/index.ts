import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';
import { Cause, Context, Deferred, Effect, Exit, References } from 'effect';

import { PoReadinessError, ReadinessNotifyError, ReadinessTaskError } from '../../dataTypes/configErrors';
/** Service name for session-scoped package initialization. */
export const PO_READINESS_SERVICE = 'po/readiness';

/** Stable machine-readable failures produced by the readiness contract. */
export const PO_READINESS_ERROR_CODE = {
  cancelled: 'PO_READINESS_CANCELLED',
  disposed: 'PO_READINESS_DISPOSED',
  duplicate: 'PO_READINESS_DUPLICATE',
  failed: 'PO_READINESS_FAILED',
  invalidArgument: 'PO_READINESS_INVALID_ARGUMENT',
  unavailable: 'PO_READINESS_UNAVAILABLE',
  waitAborted: 'PO_READINESS_WAIT_ABORTED',
} as const;

export type PoReadinessErrorCode = (typeof PO_READINESS_ERROR_CODE)[keyof typeof PO_READINESS_ERROR_CODE];
export type PoReadinessState = 'pending' | 'ready' | 'degraded' | 'failed' | 'cancelled';

export interface PoReadinessErrorDetail {
  readonly code: PoReadinessErrorCode;
  readonly message: string;
}

/** Immutable public state for the latest generation of one package. */
export interface PoReadinessSnapshot {
  readonly packageId: string;
  readonly generation: string;
  readonly state: PoReadinessState;
  readonly diagnostics: readonly string[];
  readonly error?: PoReadinessErrorDetail;
}

export interface PoReadinessTaskResult<TValue> {
  readonly value: TValue;
  readonly diagnostics?: readonly string[];
}

export type PoReadinessTask<TValue> = (signal: AbortSignal) => Promise<PoReadinessTaskResult<TValue>>;

export interface PoReadinessWaitOptions {
  readonly signal?: AbortSignal;
}

export interface PoReadinessHandle<TValue> {
  readonly packageId: string;
  readonly generation: string;
  /** Waits for this package only. Degraded initialization still returns its value. */
  wait(options?: PoReadinessWaitOptions): Promise<TValue>;
  /** Reads this handle's generation, even after a newer generation replaces it. */
  snapshot(): PoReadinessSnapshot;
}

export interface PoReadinessNotification {
  readonly packageId: string;
  readonly generation: string;
  readonly state: 'degraded' | 'failed';
  readonly diagnostics: readonly string[];
  readonly error?: PoReadinessErrorDetail;
}

/** Host-owned Effect runner bridged into the coordinator's Promise-returning APIs. */
export type PoReadinessRunEffect = <A, E>(effect: Effect.Effect<A, E>) => Promise<A>;

const standaloneRunEffect: PoReadinessRunEffect = Effect.runPromiseWith(
  Context.make(References.MinimumLogLevel, 'Info'),
);

export interface PoReadinessCoordinatorOptions {
  /** Called once when a task becomes degraded or failed. */
  readonly notify?: (notification: PoReadinessNotification) => void | Promise<void>;
  /** Admitted Effect runtime runner for task execution, waits, notifications, and disposal. */
  readonly runEffect?: PoReadinessRunEffect;
}

export interface PoReadinessCoordinator {
  start<TValue>(packageId: string, generation: string, task: PoReadinessTask<TValue>): PoReadinessHandle<TValue>;
  /** Reads the latest generation registered for a package. */
  read(packageId: string): PoReadinessSnapshot | undefined;
  /** Reads the latest generation of every registered package. */
  snapshots(): readonly PoReadinessSnapshot[];
  /** Aborts pending work and waits for every started task to settle. */
  dispose(): Promise<void>;
}

export const PO_READINESS_CONTRACT = defineServiceContract<PoReadinessCoordinator>()(PO_READINESS_SERVICE, {
  scope: 'session',
  description: 'Register package initialization work and wait until a session is ready.',
});

interface ReadinessRecord {
  readonly token: symbol;
  readonly packageId: string;
  readonly generation: string;
  readonly controller: AbortController;
  readonly terminal: Deferred.Deferred<void>;
  readonly settled: Deferred.Deferred<void>;
  state: PoReadinessState;
  diagnostics: readonly string[];
  error?: PoReadinessError;
  value?: unknown;
  hasValue: boolean;
  notified: boolean;
}

export interface PoReadinessErrorOptions {
  readonly packageId?: string;
  readonly generation?: string;
  readonly cause?: unknown;
}

function frozenDiagnostics(diagnostics: readonly string[] | undefined): readonly string[] {
  if (diagnostics === undefined) return Object.freeze([]);
  if (!Array.isArray(diagnostics) || diagnostics.some((diagnostic) => typeof diagnostic !== 'string')) {
    throw new TypeError('Po readiness task diagnostics must be an array of strings.');
  }
  return Object.freeze([...diagnostics]);
}

function errorDetail(error: PoReadinessError | undefined): PoReadinessErrorDetail | undefined {
  return error === undefined ? undefined : Object.freeze({ code: error.code, message: error.message });
}

function recordSnapshot(record: ReadinessRecord): PoReadinessSnapshot {
  return Object.freeze({
    packageId: record.packageId,
    generation: record.generation,
    state: record.state,
    diagnostics: record.diagnostics,
    ...(record.error === undefined ? {} : { error: errorDetail(record.error) }),
  });
}

function rethrowAsync(error: unknown): void {
  queueMicrotask(() => {
    throw error instanceof Error ? error : new Error(String(error));
  });
}

function waitAbortedError(record: ReadinessRecord, signal: AbortSignal): PoReadinessError {
  return new PoReadinessError({
    code: PO_READINESS_ERROR_CODE.waitAborted,
    message: `Waiting for Po package '${record.packageId}' readiness was aborted.`,
    packageId: record.packageId,
    generation: record.generation,
    cause: signal.reason,
  });
}

function waitForTerminal(
  record: ReadinessRecord,
  signal: AbortSignal | undefined,
): Effect.Effect<void, PoReadinessError> {
  const wait = Deferred.await(record.terminal);
  if (signal === undefined) return wait;
  if (signal.aborted) return Effect.fail(waitAbortedError(record, signal));

  const aborted = Effect.callback<never, PoReadinessError>((resume) => {
    const onAbort = (): void => {
      resume(Effect.fail(waitAbortedError(record, signal)));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    return Effect.sync(() => {
      signal.removeEventListener('abort', onAbort);
    });
  });
  return Effect.raceFirst(wait, aborted);
}

/** Creates the session-scoped coordinator value provided to the session. */
export function createPoReadinessCoordinator(options: PoReadinessCoordinatorOptions = {}): PoReadinessCoordinator {
  const runEffect = options.runEffect ?? standaloneRunEffect;
  const records = new Map<string, ReadinessRecord>();
  let disposed = false;
  let disposal: Promise<void> | undefined;

  const current = (record: ReadinessRecord): boolean =>
    !disposed && records.get(record.packageId)?.token === record.token && record.state === 'pending';

  const notify = (record: ReadinessRecord): void => {
    if (record.notified || (record.state !== 'degraded' && record.state !== 'failed')) return;
    record.notified = true;
    const notification = Object.freeze({
      packageId: record.packageId,
      generation: record.generation,
      state: record.state,
      diagnostics: record.diagnostics,
      ...(record.error === undefined ? {} : { error: errorDetail(record.error) }),
    });
    if (options.notify) {
      const send = options.notify;
      void runEffect(
        Effect.tryPromise({
          try: async () => {
            await send(notification);
          },
          catch: (cause) => new ReadinessNotifyError({ cause }),
        }),
      ).catch((error) => rethrowAsync(error instanceof ReadinessNotifyError ? error.cause : error));
    }
  };

  const finish = (
    record: ReadinessRecord,
    state: Exclude<PoReadinessState, 'pending'>,
    input: {
      readonly value?: unknown;
      readonly hasValue?: boolean;
      readonly diagnostics?: readonly string[];
      readonly error?: PoReadinessError;
    } = {},
  ): void => {
    if (!current(record)) return;
    record.state = state;
    record.value = input.value;
    record.hasValue = input.hasValue ?? false;
    record.diagnostics = input.diagnostics ?? Object.freeze([]);
    record.error = input.error;
    Deferred.doneUnsafe(record.terminal, Exit.void);
    notify(record);
  };

  const handleFor = <TValue>(record: ReadinessRecord): PoReadinessHandle<TValue> =>
    Object.freeze({
      packageId: record.packageId,
      generation: record.generation,
      snapshot: () => recordSnapshot(record),
      wait: (waitOptions: PoReadinessWaitOptions = {}): Promise<TValue> =>
        runEffect(
          waitForTerminal(record, waitOptions.signal).pipe(
            Effect.flatMap(() => {
              if (record.state === 'ready' || record.state === 'degraded') {
                if (!record.hasValue) {
                  return Effect.fail(
                    new PoReadinessError({
                      code: PO_READINESS_ERROR_CODE.failed,
                      message: `Po package '${record.packageId}' readiness completed without a value.`,
                      packageId: record.packageId,
                      generation: record.generation,
                    }),
                  );
                }
                return Effect.succeed(record.value as TValue);
              }
              if (record.error) return Effect.fail(record.error);
              return Effect.fail(
                new PoReadinessError({
                  code: PO_READINESS_ERROR_CODE.failed,
                  message: `Po package '${record.packageId}' readiness did not complete.`,
                  packageId: record.packageId,
                  generation: record.generation,
                }),
              );
            }),
          ),
        ),
    });

  return Object.freeze({
    start<TValue>(packageId: string, generation: string, task: PoReadinessTask<TValue>): PoReadinessHandle<TValue> {
      if (disposed) {
        throw new PoReadinessError({
          code: PO_READINESS_ERROR_CODE.disposed,
          message: 'The Po readiness coordinator has been disposed.',
          packageId,
          generation,
        });
      }
      if (typeof packageId !== 'string' || packageId.trim().length === 0) {
        throw new PoReadinessError({
          code: PO_READINESS_ERROR_CODE.invalidArgument,
          message: 'Po readiness requires a non-empty package id.',
          packageId,
          generation,
        });
      }
      if (typeof generation !== 'string' || generation.trim().length === 0) {
        throw new PoReadinessError({
          code: PO_READINESS_ERROR_CODE.invalidArgument,
          message: 'Po readiness requires a non-empty generation.',
          packageId,
          generation,
        });
      }
      if (typeof task !== 'function') {
        throw new PoReadinessError({
          code: PO_READINESS_ERROR_CODE.invalidArgument,
          message: 'Po readiness requires an initialization task.',
          packageId,
          generation,
        });
      }

      const previous = records.get(packageId);
      if (previous?.state === 'pending') {
        throw new PoReadinessError({
          code: PO_READINESS_ERROR_CODE.duplicate,
          message: `Po package '${packageId}' already has live readiness work.`,
          packageId,
          generation,
        });
      }

      const controller = new AbortController();
      const record: ReadinessRecord = {
        token: Symbol(packageId),
        packageId,
        generation,
        controller,
        terminal: Deferred.makeUnsafe<void>(),
        settled: Deferred.makeUnsafe<void>(),
        state: 'pending',
        diagnostics: Object.freeze([]),
        hasValue: false,
        notified: false,
      };
      records.set(packageId, record);

      const operation = Effect.tryPromise({
        try: async () => {
          await Promise.resolve();
          if (controller.signal.aborted) throw controller.signal.reason;
          return await task(controller.signal);
        },
        catch: (cause) => new ReadinessTaskError({ cause }),
      }).pipe(
        Effect.matchCause({
          onFailure: (cause) => {
            const raw = Cause.squash(cause);
            const error = raw instanceof ReadinessTaskError ? raw.cause : raw;
            finish(record, 'failed', {
              error: new PoReadinessError({
                code: PO_READINESS_ERROR_CODE.failed,
                message: `Po package '${packageId}' readiness failed: ${error instanceof Error ? error.message : String(error)}`,
                packageId,
                generation,
                cause: error,
              }),
            });
          },
          onSuccess: (result) => {
            if (!current(record)) return;
            if (result === null || typeof result !== 'object' || !Object.hasOwn(result, 'value')) {
              finish(record, 'failed', {
                error: new PoReadinessError({
                  code: PO_READINESS_ERROR_CODE.failed,
                  message: `Po package '${packageId}' returned an invalid readiness result.`,
                  packageId,
                  generation,
                }),
              });
              return;
            }
            try {
              const diagnostics = frozenDiagnostics(result.diagnostics);
              finish(record, diagnostics.length === 0 ? 'ready' : 'degraded', {
                value: result.value,
                hasValue: true,
                diagnostics,
              });
            } catch (error) {
              finish(record, 'failed', {
                error: new PoReadinessError({
                  code: PO_READINESS_ERROR_CODE.failed,
                  message: `Po package '${packageId}' returned an invalid readiness result.`,
                  packageId,
                  generation,
                  cause: error,
                }),
              });
            }
          },
        }),
        Effect.ensuring(
          Effect.sync(() => {
            Deferred.doneUnsafe(record.settled, Exit.void);
          }),
        ),
      );
      void runEffect(operation).catch(rethrowAsync);

      return handleFor<TValue>(record);
    },

    read(packageId: string): PoReadinessSnapshot | undefined {
      const record = records.get(packageId);
      return record === undefined ? undefined : recordSnapshot(record);
    },

    snapshots(): readonly PoReadinessSnapshot[] {
      return Object.freeze([...records.values()].map(recordSnapshot));
    },

    dispose(): Promise<void> {
      if (disposal) return disposal;
      disposed = true;
      const pendingRecords = [...records.values()];
      for (const record of pendingRecords) {
        if (record.state === 'pending') {
          const error = new PoReadinessError({
            code: PO_READINESS_ERROR_CODE.cancelled,
            message: `Po package '${record.packageId}' readiness was cancelled.`,
            packageId: record.packageId,
            generation: record.generation,
          });
          record.state = 'cancelled';
          record.error = error;
          Deferred.doneUnsafe(record.terminal, Exit.void);
          record.controller.abort(error);
        }
      }
      disposal = runEffect(
        Effect.forEach(pendingRecords, (record) => Deferred.await(record.settled), {
          concurrency: 'unbounded',
          discard: true,
        }),
      );
      return disposal;
    },
  });
}
