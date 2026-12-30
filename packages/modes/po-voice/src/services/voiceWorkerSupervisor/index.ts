import { Context, Deferred, Effect, Fiber, Option } from 'effect';

import { rethrowVoiceCause, voiceBoundaryFailure } from '../../dataTypes/voiceBoundaryFailure';
import { defaultVoiceLogger, type VoiceLogger } from '../voiceLogger';
import type { VoiceWorkerEvent } from '../voiceWorkerProtocol';
import { parseVoiceWorkerEvent } from '../voiceWorkerProtocol';

const runSupervisor = Effect.runPromiseWith(Context.empty());
const terminate = (worker: VoiceWorkerHandle) =>
  Effect.tryPromise({
    try: () => worker.terminate(),
    catch: (cause) => ({ _tag: 'WorkerTerminationError' as const, cause }),
  });
const DEFAULT_HEARTBEAT_TIMEOUT_MS = 4_000;
const DEFAULT_HEARTBEAT_CHECK_MS = 1_000;
const DEFAULT_MAX_RESTARTS = 3;

type VoiceWorkerSupervisorDiagnosticReason = 'malformed_event' | 'restart_spawn_failed';
export interface VoiceWorkerHandle {
  postMessage(value: unknown): void;
  on(event: 'message', listener: (value: unknown) => void): this;
  on(event: 'error', listener: (error: Error) => void): this;
  on(event: 'exit', listener: (code: number) => void): this;
  terminate(): Promise<number>;
  unref(): void;
  closeMedia?(): Promise<void>;
}

export interface VoiceWorkerSupervisorOptions {
  createWorker: () => VoiceWorkerHandle;
  onEvent: (event: VoiceWorkerEvent) => void;
  canRestart?: () => boolean;
  onSpawn?: () => void;
  onRestart?: (reason: 'error' | 'exit' | 'heartbeat') => void;
  onExhausted?: (reason: 'error' | 'exit' | 'heartbeat') => void;
  heartbeatTimeoutMs?: number;
  heartbeatCheckMs?: number;
  maxRestarts?: number;
  now?: () => number;
  logger?: VoiceLogger;
}

export class VoiceWorkerSupervisor {
  private readonly options: VoiceWorkerSupervisorOptions;
  private readonly now: () => number;
  private readonly logger: VoiceLogger;
  private worker: VoiceWorkerHandle | undefined;
  private exited = Deferred.makeUnsafe<void>();
  private stopHeartbeat: (() => void) | undefined;
  private readonly retiring = new Set<Fiber.Fiber<void>>();
  private retirementFailure: Error | undefined;
  private shutdownBarrier: Promise<void> | undefined;
  private generation = 0;
  private restarts = 0;
  private lastHeartbeatAt = 0;
  private stopping = false;

  public constructor(options: VoiceWorkerSupervisorOptions) {
    this.options = options;
    this.now = options.now ?? Date.now;
    this.logger = options.logger ?? defaultVoiceLogger;
  }

  public start(): void {
    if (this.worker) return;
    if (this.shutdownBarrier || this.retiring.size || this.retirementFailure)
      throw new Error('Voice worker shutdown is not confirmed.');
    this.stopping = false;
    this.restarts = 0;
    try {
      this.spawn();
    } catch (error) {
      const failed = this.beginStop();
      if (failed) this.retire(failed);
      throw error;
    }
    if (!this.worker) return;
    const checkMs = this.options.heartbeatCheckMs ?? DEFAULT_HEARTBEAT_CHECK_MS;
    this.stopHeartbeat = Effect.runCallbackWith(Context.empty())(
      Effect.callback<never>(() => {
        const timer = setInterval(() => this.checkHeartbeat(), checkMs);
        timer.unref();
        return Effect.sync(() => clearInterval(timer));
      }),
    );
  }

  public get running(): boolean {
    return !!this.worker;
  }

  public postMessage(value: unknown): void {
    if (!this.worker) throw new Error('Voice worker is not running.');
    this.worker.postMessage(value);
  }

  public stop(): Promise<void> {
    return this.stopGracefully(0);
  }

  public stopGracefully(timeoutMs: number): Promise<void> {
    if (this.shutdownBarrier) return this.shutdownBarrier;
    const worker = this.beginStop();
    const exited = this.exited;
    this.shutdownBarrier = runSupervisor(
      Effect.gen(function* () {
        if (!worker) return;
        if (timeoutMs > 0) {
          const result = yield* Deferred.await(exited).pipe(Effect.timeoutOption(timeoutMs));
          if (Option.isSome(result)) return;
        }
        yield* terminate(worker).pipe(Effect.mapError((error) => voiceBoundaryFailure(error.cause)));
      }).pipe(
        Effect.ensuring(worker ? this.closeMedia(worker) : Effect.void),
        Effect.ensuring(Fiber.awaitAll([...this.retiring])),
        Effect.andThen(() => (this.retirementFailure ? Effect.fail(this.retirementFailure) : Effect.void)),
      ),
    )
      .then(() => {
        this.shutdownBarrier = undefined;
      })
      .catch(rethrowVoiceCause);
    return this.shutdownBarrier;
  }

  private closeMedia(worker: VoiceWorkerHandle) {
    return Effect.tryPromise({
      try: () => worker.closeMedia?.() ?? Promise.resolve(),
      catch: voiceBoundaryFailure,
    }).pipe(
      Effect.catch((failure) =>
        Effect.sync(() => {
          this.retirementFailure ??= new Error('Voice worker capture release failed.', { cause: failure.cause });
        }),
      ),
    );
  }

  private retire(worker: VoiceWorkerHandle, completed?: () => void): void {
    const retiring = Effect.runForkWith(Context.empty())(
      terminate(worker).pipe(
        Effect.ensuring(this.closeMedia(worker)),
        Effect.asVoid,
        Effect.catch((error) => {
          this.retirementFailure ??= new Error('Voice worker termination failed.', { cause: error.cause });
          return Effect.sync(() => this.logger.warn('Voice worker termination failed.'));
        }),
      ),
    );
    this.retiring.add(retiring);
    retiring.addObserver(() => {
      this.retiring.delete(retiring);
      completed?.();
    });
  }

  private reportReason(reason: VoiceWorkerSupervisorDiagnosticReason): void {
    this.logger.warn(`Voice worker supervision error: ${reason}.`);
  }
  private beginStop(): VoiceWorkerHandle | undefined {
    this.stopping = true;
    this.generation += 1;
    this.stopHeartbeat?.();
    this.stopHeartbeat = undefined;
    const worker = this.worker;
    this.worker = undefined;
    return worker;
  }

  private spawn(): void {
    const worker = this.options.createWorker();
    const generation = this.generation + 1;
    this.generation = generation;
    this.worker = worker;
    this.lastHeartbeatAt = this.now();
    let lastEventSequence = -1;

    worker.on('message', (value) => {
      if (generation !== this.generation || this.stopping) return;
      let event: VoiceWorkerEvent;
      try {
        event = parseVoiceWorkerEvent(value);
      } catch {
        this.reportReason('malformed_event');
        this.restart('error', generation);
        return;
      }
      if (event.sequence <= lastEventSequence) {
        this.restart('error', generation);
        return;
      }
      lastEventSequence = event.sequence;
      // A worker-wide fallback is not a failed turn. Never dispatch it to capture state machines.
      if (
        event.kind === 'failure' &&
        event.recoverable &&
        event.sessionId === undefined &&
        event.captureId === undefined &&
        event.turnId === undefined &&
        event.revision === undefined &&
        /^speech_detector_unavailable_(init|prepare_reset|frame_push|active_reset)$/u.test(event.code)
      ) {
        this.logger.warn(event.code);
        return;
      }
      if (event.kind === 'heartbeat' || event.kind === 'ready') this.lastHeartbeatAt = this.now();
      this.options.onEvent(event);
    });
    worker.on('error', () => this.restart('error', generation));
    const exited = Deferred.makeUnsafe<void>();
    this.exited = exited;
    worker.on('exit', () => {
      Deferred.doneUnsafe(exited, Effect.void);
      this.restart('exit', generation);
    });
    worker.unref();
    this.options.onSpawn?.();
  }

  private checkHeartbeat(): void {
    if (!this.worker || this.stopping) return;
    const timeoutMs = this.options.heartbeatTimeoutMs ?? DEFAULT_HEARTBEAT_TIMEOUT_MS;
    if (this.now() - this.lastHeartbeatAt > timeoutMs) this.restart('heartbeat', this.generation);
  }

  private restart(reason: 'error' | 'exit' | 'heartbeat', generation: number): void {
    if (this.stopping || generation !== this.generation) return;
    const previous = this.worker;
    this.worker = undefined;
    this.generation += 1;
    const retiringGeneration = this.generation;
    if (!previous) return;
    this.retire(previous, () => {
      if (this.stopping || this.generation !== retiringGeneration) return;
      this.replace(reason, retiringGeneration);
    });
  }

  private replace(reason: 'error' | 'exit' | 'heartbeat', generation: number): void {
    const maxRestarts = this.options.maxRestarts ?? DEFAULT_MAX_RESTARTS;
    if (this.retirementFailure || this.restarts >= maxRestarts || this.options.canRestart?.() === false) {
      this.stopHeartbeat?.();
      this.stopHeartbeat = undefined;
      this.options.onExhausted?.(reason);
      return;
    }
    this.restarts += 1;
    try {
      this.options.onRestart?.(reason);
      if (this.stopping || generation !== this.generation) return;
      this.spawn();
    } catch {
      // A synchronous launch failure has no worker exit event to release readiness.
      this.reportReason('restart_spawn_failed');
      const failed = this.beginStop();
      if (failed) this.retire(failed);
      this.options.onExhausted?.('error');
    }
  }
}
