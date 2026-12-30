import type { ResolvedVoiceConfig } from '@agimon-ai/po-config';
import { Context, Deferred, Effect } from 'effect';

import { voiceBoundaryCause, voiceBoundaryFailure } from '../../dataTypes/voiceBoundaryFailure';
import type { IClock, ITtsAdapter, NarrationKind } from '../../types';
import type { IVoiceNarrationCompactor } from '../fallbackNarration';
import {
  NarrationPlaybackCoordinator,
  type NarrationPlaybackOutcome,
  type NarrationPlaybackSettlement,
} from '../narration';

const runPlayback = Effect.runPromiseWith(Context.empty());
const NARRATION_HISTORY_MS = 60_000;
const MAX_RECENT_NARRATIONS = 16;
const MAX_DETERMINISTIC_COMPACTION_CHARACTERS = 640;
const NARRATION_PLAYBACK_FAILED_EVENT = 'po_voice.narration_playback_failed';
const NARRATION_LIFECYCLE_OBSERVER_FAILED_EVENT = 'po_voice.narration_lifecycle_observer_failed';
const NARRATION_COMPACTION_FAILED_EVENT = 'po_voice.narration_compaction_failed';

export interface VoiceNarrationPlaybackLogger {
  recordError(event: string, error: unknown, attributes?: Record<string, unknown>): void | Promise<void>;
}

export interface VoiceNarrationPlaybackDependencies {
  tts: ITtsAdapter;
  clock: IClock;
  logger: VoiceNarrationPlaybackLogger;
  notify(message: string, level: 'warning'): void;
  onPlaybackStarted(generation: number, referenceText: string): void;
  onPlaybackEnded(generation: number): void;
}

interface NarrationCaller {
  settled: boolean;
  signal?: AbortSignal;
  onAbort?: () => void;
  completion: Deferred.Deferred<NarrationPlaybackOutcome>;
}

interface QueuedNarration {
  compacted?: boolean;
  text: string;
  kind: Extract<NarrationKind, 'final' | 'clarification'>;
  callers: NarrationCaller[];
  abort?: AbortController;
  stopObserving?: () => void;
}

interface NarrationCompaction {
  generation: number;
  controller: AbortController;
  entries: QueuedNarration[];
}

export class VoiceNarrationPlayback {
  private active = false;
  private enabled = true;
  private deferred = false;
  private replacingTurn = false;
  private config: ResolvedVoiceConfig | undefined;
  private compactor: IVoiceNarrationCompactor | undefined;
  private playback: NarrationPlaybackCoordinator | undefined;
  private suppressed = false;
  private activationGeneration = 0;
  private playbackGeneration = 0;
  private currentNarration: string | undefined;
  private recentNarrations: Array<{ text: string; expiresAt: number }> = [];
  private activeNarration: QueuedNarration | undefined;
  private pendingNarrations: QueuedNarration[] = [];
  private compaction: NarrationCompaction | undefined;
  private deactivation: Promise<void> | undefined;

  public constructor(private readonly dependencies: VoiceNarrationPlaybackDependencies) {}

  public activate(config: ResolvedVoiceConfig, compactor?: IVoiceNarrationCompactor): void {
    if (this.playback) throw new Error('Voice narration playback must be deactivated before activation.');
    this.active = true;
    this.suppressed = false;
    this.enabled = true;
    this.deferred = false;
    this.replacingTurn = false;
    this.config = config;
    this.compactor = compactor;
    const activationGeneration = this.activationGeneration + 1;
    this.activationGeneration = activationGeneration;
    this.playbackGeneration = 0;
    this.currentNarration = undefined;
    this.recentNarrations = [];
    this.activeNarration = undefined;
    this.pendingNarrations = [];
    this.compaction = undefined;
    this.playback = new NarrationPlaybackCoordinator(
      this.dependencies.tts,
      (event) => {
        if (activationGeneration !== this.activationGeneration) return;
        if (event.kind === 'started') {
          this.playbackGeneration += 1;
          this.currentNarration = event.request.text;
          this.dependencies.onPlaybackStarted(this.playbackGeneration, event.request.text);
          return;
        }
        this.dependencies.onPlaybackEnded(this.playbackGeneration);
        const result = event.result;
        const retainReference =
          result !== undefined &&
          (result.outcome === 'aborted' ||
            result.outcome === 'stopped' ||
            (result.outcome === 'completed' && result.process.code === 0));
        if (retainReference) {
          this.recentNarrations.push({
            text: event.request.text,
            expiresAt: this.dependencies.clock.now() + NARRATION_HISTORY_MS,
          });
          while (this.recentNarrations.length > MAX_RECENT_NARRATIONS) this.recentNarrations.shift();
        }
        this.currentNarration = undefined;
      },
      () => {
        this.recordTelemetryError(NARRATION_LIFECYCLE_OBSERVER_FAILED_EVENT);
      },
    );
  }

  public deactivate(): Promise<void> {
    this.active = false;
    this.deactivation ??= runPlayback(this.finishDeactivation()).finally(() => {
      this.deactivation = undefined;
    });
    return this.deactivation;
  }

  public setDeferred(deferred: boolean): void {
    if (this.deferred === deferred) return;
    this.deferred = deferred;
    if (!deferred) {
      this.replacingTurn = false;
      this.pump();
    }
  }

  public supersedeDeferredPlayback(): void {
    if (!this.deferred) return;
    this.replacingTurn = true;
    this.clearQueued('interrupted');
  }

  public get outputSuppressed(): boolean {
    return this.active && this.suppressed;
  }

  public async setOutputSuppressed(suppressed: boolean): Promise<void> {
    if (!this.active) throw new Error('Voice narration is not active.');
    this.suppressed = suppressed;
    if (suppressed) await this.abortPlayback();
  }

  public narrate(
    text: string,
    kind: Extract<NarrationKind, 'final' | 'clarification'>,
    signal?: AbortSignal,
  ): Promise<NarrationPlaybackOutcome> {
    if (!this.active || this.suppressed || !this.config || !this.playback) return Promise.resolve('interrupted');
    if (this.replacingTurn && kind === 'final') return Promise.resolve('interrupted');
    if (!this.enabled) return Promise.resolve('failed');
    if (!this.config.autoCapture || !text.trim()) return Promise.resolve('failed');

    const completion = Deferred.makeUnsafe<NarrationPlaybackOutcome>();
    const caller: NarrationCaller = { settled: false, ...(signal ? { signal } : {}), completion };
    const entry: QueuedNarration = { text, kind, callers: [caller] };
    if (signal) {
      caller.onAbort = () => this.cancelCaller(caller);
      signal.addEventListener('abort', caller.onAbort, { once: true });
    }
    if (signal?.aborted) {
      this.settleCaller(caller, 'interrupted');
    } else if (!this.deferred && !this.activeNarration && !this.compaction && this.pendingNarrations.length === 0) {
      this.startNarration(entry);
    } else {
      this.pendingNarrations.push(entry);
      this.compactPending();
    }
    return runPlayback(Deferred.await(completion));
  }

  public abortPlayback(): Promise<void> {
    return runPlayback(this.stopPlayback());
  }

  private readonly stopPlayback = Effect.fnUntraced({ self: this }, function* () {
    this.clearQueued('interrupted');
    const playback = this.playback;
    if (!playback) return;
    yield* Effect.tryPromise({ try: () => playback.abortAll(), catch: voiceBoundaryFailure }).pipe(
      Effect.tapError((error) =>
        Effect.sync(() => this.disableAfterFailure('final', { outcome: 'failed', error: voiceBoundaryCause(error) })),
      ),
    );
  });

  public references(): readonly string[] {
    const now = this.dependencies.clock.now();
    this.recentNarrations = this.recentNarrations.filter((entry) => entry.expiresAt >= now);
    return [
      ...(this.currentNarration ? [this.currentNarration] : []),
      ...this.recentNarrations.map((entry) => entry.text),
    ];
  }

  private compactPending(): void {
    const compactor = this.compactor;
    if (!compactor || this.compaction || this.pendingNarrations.length < 2) return;
    const entries = this.pendingNarrations.splice(0);
    const controller = new AbortController();
    const operation: NarrationCompaction = {
      generation: this.activationGeneration,
      controller,
      entries,
    };
    this.compaction = operation;
    // The activation owns the compactor, not any one of the represented callers.
    Effect.runForkWith(Context.empty())(
      Effect.tryPromise({
        try: () =>
          compactor.compact(
            entries.map((entry) => entry.text),
            controller.signal,
          ),
        catch: voiceBoundaryFailure,
      }).pipe(
        Effect.match({
          onSuccess: (summary) => this.finishCompaction(operation, summary),
          onFailure: () => this.failCompaction(operation),
        }),
      ),
      { signal: controller.signal },
    );
  }

  private finishCompaction(operation: NarrationCompaction, summary: string): void {
    if (
      this.compaction !== operation ||
      operation.generation !== this.activationGeneration ||
      operation.controller.signal.aborted
    )
      return;
    this.compaction = undefined;
    const callers = operation.entries.flatMap((entry) => entry.callers).filter((caller) => !caller.settled);
    if (callers.length > 0) {
      const kind = operation.entries.some((entry) => entry.kind === 'clarification') ? 'clarification' : 'final';
      this.pendingNarrations.unshift({ text: summary, kind, callers, compacted: true });
    }
    this.compactPending();
    this.pump();
  }

  private failCompaction(operation: NarrationCompaction): void {
    if (
      this.compaction !== operation ||
      operation.generation !== this.activationGeneration ||
      operation.controller.signal.aborted
    )
      return;
    this.compaction = undefined;
    const callers = operation.entries.flatMap((entry) => entry.callers).filter((caller) => !caller.settled);
    if (callers.length > 0) {
      const kind = operation.entries.some((entry) => entry.kind === 'clarification') ? 'clarification' : 'final';
      this.pendingNarrations.unshift({
        compacted: true,
        text: this.deterministicCompaction(operation.entries.map((entry) => entry.text)),
        kind,
        callers,
      });
    }
    this.pump();
    this.recordTelemetryError(NARRATION_COMPACTION_FAILED_EVENT);
  }

  private startNarration(entry: QueuedNarration): void {
    if (!this.playback || !this.config?.autoCapture || !this.active || !this.enabled) {
      this.settleEntry(entry, this.active ? 'failed' : 'interrupted');
      return;
    }
    const abort = new AbortController();
    entry.abort = abort;
    this.activeNarration = entry;
    const playback = this.playback;
    const config = this.config.autoCapture.tts;
    // Await physical settlement even when the caller aborts; never overlap output.
    entry.stopObserving = Effect.runCallbackWith(Context.empty())(
      Effect.tryPromise({
        try: () => playback.enqueue({ kind: entry.kind, text: entry.text, config }, abort.signal),
        catch: voiceBoundaryFailure,
      }).pipe(
        Effect.match({
          onSuccess: (settlement) => this.finishNarration(entry, settlement),
          onFailure: (error) => this.finishNarration(entry, { outcome: 'failed', error: voiceBoundaryCause(error) }),
        }),
      ),
    );
  }

  private finishNarration(entry: QueuedNarration, settlement: NarrationPlaybackSettlement): void {
    if (this.activeNarration !== entry) return;
    this.activeNarration = undefined;
    // Only the summary was spoken, not the individual requests it replaced.
    this.settleEntry(entry, entry.compacted && settlement.outcome === 'completed' ? 'superseded' : settlement.outcome);
    if (settlement.outcome === 'failed') {
      this.disableAfterFailure(entry.kind, settlement);
      this.clearQueued('failed');
      return;
    }
    this.pump();
  }

  private pump(): void {
    if (this.suppressed || this.deferred || this.activeNarration || this.compaction || !this.active || !this.enabled)
      return;
    const next = this.pendingNarrations.shift();
    if (next) this.startNarration(next);
  }

  private deterministicCompaction(narrations: readonly string[]): string {
    const separatorCharacters = Math.max(0, narrations.length - 1);
    const itemLimit = Math.max(
      1,
      Math.floor((MAX_DETERMINISTIC_COMPACTION_CHARACTERS - separatorCharacters) / Math.max(1, narrations.length)),
    );
    const combined = narrations
      .map((narration) => Array.from(narration.trim()).slice(0, itemLimit).join('').trim())
      .filter(Boolean)
      .join(' ');
    return Array.from(combined).slice(0, MAX_DETERMINISTIC_COMPACTION_CHARACTERS).join('');
  }

  private cancelCaller(caller: NarrationCaller): void {
    if (!this.settleCaller(caller, 'interrupted')) return;
    const entry =
      (this.activeNarration?.callers.includes(caller) ? this.activeNarration : undefined) ??
      this.pendingNarrations.find((candidate) => candidate.callers.includes(caller)) ??
      this.compaction?.entries.find((candidate) => candidate.callers.includes(caller));
    if (!entry || entry.callers.some((candidate) => !candidate.settled)) return;
    if (this.activeNarration === entry) {
      entry.abort?.abort(caller.signal?.reason);
      return;
    }
    const index = this.pendingNarrations.indexOf(entry);
    if (index >= 0) this.pendingNarrations.splice(index, 1);
  }

  private settleCaller(caller: NarrationCaller, outcome: NarrationPlaybackOutcome): boolean {
    if (caller.settled) return false;
    caller.settled = true;
    if (caller.signal && caller.onAbort) caller.signal.removeEventListener('abort', caller.onAbort);
    Deferred.doneUnsafe(caller.completion, Effect.succeed(outcome));
    return true;
  }

  private settleEntry(entry: QueuedNarration, outcome: NarrationPlaybackOutcome): void {
    for (const caller of entry.callers) this.settleCaller(caller, outcome);
  }

  private clearQueued(outcome: NarrationPlaybackOutcome): void {
    const compaction = this.compaction;
    this.compaction = undefined;
    if (compaction) {
      compaction.controller.abort(new Error('Narration compaction stopped.'));
      for (const entry of compaction.entries) this.settleEntry(entry, outcome);
    }
    for (const entry of this.pendingNarrations) this.settleEntry(entry, outcome);
    this.pendingNarrations = [];
  }

  private readonly finishDeactivation = Effect.fnUntraced({ self: this }, function* () {
    const playback = this.playback;
    try {
      // stopPlayback has already reported the failure to the activation.
      yield* Effect.result(this.stopPlayback());
    } finally {
      if (this.playback === playback) this.playback = undefined;
      this.deferred = false;
      this.config = undefined;
      this.compactor = undefined;
      this.currentNarration = undefined;
      this.recentNarrations = [];
      // Failed physical abort must not leave an old activation's callers or observer live.
      if (this.activeNarration) {
        this.activeNarration.stopObserving?.();
        this.settleEntry(this.activeNarration, 'interrupted');
        this.activeNarration = undefined;
      }
    }
  });

  private disableAfterFailure(kind: NarrationKind, settlement: NarrationPlaybackSettlement): void {
    if (!this.enabled) return;
    this.enabled = false;
    this.recordTelemetryError(NARRATION_PLAYBACK_FAILED_EVENT, {
      'narration.kind': kind,
      'narration.outcome': settlement.outcome,
    });
    this.dependencies.notify('Autonomous voice narration was disabled for this activation', 'warning');
  }

  /**
   * Telemetry-only boundary: isolates synchronous exceptions, rejected promises,
   * and never-settling loggers so diagnostics never block or alter playback.
   */
  private recordTelemetryError(event: string, attributes?: Record<string, unknown>): void {
    // Do not forward provider exceptions, including non-enumerable messages or causes.
    const error = new Error(event);
    void Promise.resolve()
      .then(() =>
        attributes === undefined
          ? this.dependencies.logger.recordError(event, error)
          : this.dependencies.logger.recordError(event, error, attributes),
      )
      .catch(() => undefined);
  }
}
