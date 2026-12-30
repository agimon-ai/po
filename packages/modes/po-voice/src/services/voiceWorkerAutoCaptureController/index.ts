import type { ResolvedVoiceConfig } from '@agimon-ai/po-config';
import type { PoHubMediaRegistration } from '@agimon-ai/po-core/hubChannel';
import { Cause, Context, Deferred, Effect } from 'effect';

import { AutoCaptureError } from '../../dataTypes/voiceServiceErrors';
import type { AutoCaptureActivationState, AutoCaptureUi, IClock, ITtsAdapter } from '../../types';
import type { AutonomousTurnNonceFactory } from '../autonomousTurn';
import { AutonomousVoiceSession } from '../autonomousVoiceSession';
import { AutonomousVoiceTelemetry, type AutonomousVoiceTelemetrySink } from '../autonomousVoiceTelemetry';
import type { IVoiceCommandCorrector, VoiceCommandContext } from '../commandCorrection';
import type { IVoiceNarrationCompactor, IVoiceTurnFallbackNarrator } from '../fallbackNarration';
import type { NarrationPlaybackOutcome } from '../narration';
import { VoiceNarrationPlayback, type VoiceNarrationPlaybackLogger } from '../narrationPlayback';
import type { IVoiceTranscriptAdjudicator } from '../transcriptAdmission';
import type { VoiceDeliveryDependencies } from '../voiceDelivery';
import type { VoiceWorkerClientOptions } from '../voiceWorkerClient/sync';
import { MAX_WORKER_DRAIN_TIMEOUT_MS } from '../voiceWorkerProtocol';
import type { VoiceWorkerSessionClientFactory } from '../voiceWorkerSessionController';
import { defaultSpoolDirectory, defaultClient, defaultTelemetry } from './sync';

const runAuto = Effect.runPromiseWith(Context.empty());
const autoIo = <A>(action: () => Promise<A>) =>
  Effect.tryPromise({
    try: action,
    catch: (cause) => new AutoCaptureError({ message: cause instanceof Error ? cause.message : String(cause), cause }),
  });
const FALLBACK_NARRATION_GENERATION_FAILED_EVENT = 'po_voice.fallback_narration_generation_failed';

export interface VoiceWorkerAutoCaptureTelemetrySink extends AutonomousVoiceTelemetrySink {
  recordError: VoiceNarrationPlaybackLogger['recordError'];
  shutdown(): Promise<void>;
}

interface VoiceAdmissionAuthority {
  readonly ownershipEpoch: number;
  readonly registration: PoHubMediaRegistration;
  readonly signal?: AbortSignal;
}

export interface VoiceAdmissionTicket {
  readonly ownershipEpoch: number;
  readonly registration: PoHubMediaRegistration;
  readonly captureSessionId: string;
  readonly deadlineAtMs: number;
}

export interface VoiceWorkerAutoCaptureDependencies {
  generationRetirement?: AbortSignal;
  admissionAuthority?(): VoiceAdmissionAuthority | undefined;
  loadConfig(): ResolvedVoiceConfig;
  spoolDirectory?: string;
  resolveActivation(reference: string | undefined): Promise<{
    corrector?: IVoiceCommandCorrector;
    adjudicator?: IVoiceTranscriptAdjudicator;
    fallbackNarrator: IVoiceTurnFallbackNarrator & Partial<IVoiceNarrationCompactor>;
  }>;
  tts: ITtsAdapter;
  clock: IClock;
  deliver(
    ...args: [...Parameters<VoiceDeliveryDependencies['deliver']>, ticket?: VoiceAdmissionTicket]
  ): ReturnType<VoiceDeliveryDependencies['deliver']>;
  manualState(): 'idle' | 'recording' | 'transcribing';
  commandContext?(): VoiceCommandContext | undefined;
  onActivationStateChange?(state: AutoCaptureActivationState): void;
  clientFactory?: VoiceWorkerSessionClientFactory;
  telemetrySink?: VoiceWorkerAutoCaptureTelemetrySink;
  identityNonceFactory?: AutonomousTurnNonceFactory;
}

export class VoiceWorkerAutoCaptureController {
  private activationState: AutoCaptureActivationState = 'disabled';
  private activationRevision = 0;
  private session: AutonomousVoiceSession | undefined;
  private ui: AutoCaptureUi | undefined;
  private readonly narration: VoiceNarrationPlayback;
  private readonly telemetrySink: VoiceWorkerAutoCaptureTelemetrySink;
  readonly #telemetry: AutonomousVoiceTelemetry;
  #fallbackNarrator: (IVoiceTurnFallbackNarrator & Partial<IVoiceNarrationCompactor>) | undefined;
  private fallbackNarration: AbortController | undefined;
  private shutdownInFlight: Promise<void> | undefined;
  private activationErrorMessage: string | undefined;
  private disabled = Deferred.makeUnsafe<void, AutoCaptureError>();
  private pendingDeactivation: Promise<void> | undefined;
  private ticket: VoiceAdmissionTicket | undefined;
  private disposed = false;
  private replies = false;

  private get retired(): boolean {
    return this.disposed || !!this.dependencies.generationRetirement?.aborted;
  }

  public constructor(private readonly dependencies: VoiceWorkerAutoCaptureDependencies) {
    this.telemetrySink = dependencies.telemetrySink ?? defaultTelemetry();
    this.#telemetry = new AutonomousVoiceTelemetry(this.telemetrySink, dependencies.clock.now());
    this.narration = new VoiceNarrationPlayback({
      tts: dependencies.tts,
      clock: dependencies.clock,
      logger: this.telemetrySink,
      notify: (message, level) => this.ui?.notify(message, level),
      onPlaybackStarted: (generation, referenceText) => this.session?.playbackStarted(generation, referenceText),
      onPlaybackEnded: (generation) => this.session?.playbackEnded(generation),
    });
    dependencies.generationRetirement?.addEventListener(
      'abort',
      () => {
        this.abortFallbackNarration('Voice generation retired.');
        if (this.session) this.session.revoke();
        else if (this.replies) this.interruptSpeech();
      },
      { once: true },
    );
  }

  public get state(): AutoCaptureActivationState {
    return this.activationState;
  }

  public get activationId(): number {
    return this.activationRevision;
  }

  public get activationError(): string | undefined {
    return this.activationErrorMessage;
  }

  public get microphoneMuted(): boolean {
    return this.session?.microphoneMuted ?? false;
  }

  public setMicrophoneMuted(muted: boolean): void {
    if (this.activationState === 'disabled' || this.retired) return;
    this.session?.setMicrophoneMuted(muted);
  }

  public toggle(ui: AutoCaptureUi): Promise<void> {
    return this.activationState === 'disabled' ? this.activate(ui) : this.deactivate(ui);
  }

  public activate(ui: AutoCaptureUi): Promise<void> {
    return runAuto(
      Effect.gen({ self: this }, function* () {
        this.ui = ui;
        if (this.retired) {
          ui.notify('Autonomous voice has been shut down', 'error');
          return;
        }
        if (this.pendingDeactivation || this.activationState === 'draining') yield* Deferred.await(this.disabled);
        if (this.retired) {
          ui.notify('Autonomous voice has been shut down', 'error');
          return;
        }
        if (this.activationState !== 'disabled') return;
        if (this.replies) yield* autoIo(() => this.disableReplies());
        if (this.retired) return;
        yield* this.#enable(ui);
      }),
    );
  }

  public deactivate(ui: AutoCaptureUi): Promise<void> {
    this.ui = ui;
    if (this.pendingDeactivation) return this.pendingDeactivation;
    if (this.shutdownInFlight) return this.shutdownInFlight;
    if (this.activationState === 'disabled') return Promise.resolve();
    // Publish the latch before XState can synchronously notify a reentrant caller.
    const stopping = runAuto(Deferred.await(this.disabled));
    this.pendingDeactivation = stopping;
    // Match the machine's graceful stop budget, even if its timer callback is delayed.
    const deadlineAtMs = this.dependencies.clock.now() + MAX_WORKER_DRAIN_TIMEOUT_MS;
    if (this.ticket) this.ticket = Object.freeze({ ...this.ticket, deadlineAtMs });
    if (this.activationState === 'starting') this.activationRevision += 1;
    if (!this.session) void runAuto(this.#resetLocal(ui));
    else if (this.activationState !== 'draining') this.session.toggleOff(deadlineAtMs);
    return stopping;
  }

  public shutdown(ui = this.ui): Promise<void> {
    this.shutdownInFlight ??= runAuto(this.performShutdown(ui));
    return this.shutdownInFlight;
  }

  public narrateAgent(text: string, signal?: AbortSignal): Promise<NarrationPlaybackOutcome> {
    if (this.retired || this.activationState !== 'active') return Promise.resolve('interrupted');
    return this.narration.narrate(text, 'final', signal);
  }

  public narrateExternal(text: string, signal?: AbortSignal): Promise<NarrationPlaybackOutcome> {
    if (this.retired || this.activationState !== 'active') return Promise.resolve('interrupted');
    return this.narration.narrate(text, 'clarification', signal);
  }

  /** Output is not a capture activation. Only settlement fallback may use this path. */
  public enableReplies(narrator: IVoiceTurnFallbackNarrator, config = this.dependencies.loadConfig()): void {
    if (this.retired || this.activationState !== 'disabled' || this.replies)
      throw new Error('Voice playback is already in use.');
    if (!config.autoCapture) throw new Error('Configure Voice before enabling spoken replies.');
    this.dependencies.tts.preflight(config.autoCapture.tts);
    this.narration.activate(config);
    this.#fallbackNarrator = narrator;
    this.replies = true;
  }

  public async disableReplies(): Promise<void> {
    if (!this.replies) return;
    this.replies = false;
    this.abortFallbackNarration('Spoken replies stopped.');
    this.#fallbackNarrator = undefined;
    await this.narration.deactivate();
  }

  public get outputSuppressed(): boolean {
    return this.narration.outputSuppressed;
  }

  public async setOutputSuppressed(suppressed: boolean): Promise<void> {
    if (this.retired || (!this.replies && this.activationState !== 'active'))
      throw new Error('Voice output is not active.');
    const playback = this.narration.setOutputSuppressed(suppressed);
    if (suppressed) this.abortFallbackNarration('Voice output silenced.');
    await playback;
  }

  get #outputReady(): boolean {
    return !this.outputSuppressed && !this.retired && (this.replies || this.activationState === 'active');
  }

  public narrateFallback(finalResponse: string, signal?: AbortSignal): Promise<NarrationPlaybackOutcome> {
    return runAuto(
      Effect.gen({ self: this }, function* () {
        const narrator = this.#fallbackNarrator;
        if (!this.#outputReady) return 'interrupted' as const;
        if (!narrator) return 'failed' as const;

        this.abortFallbackNarration('Fallback narration was superseded by a newer turn.');
        const controller = new AbortController();
        const cancel = (): void => controller.abort(signal?.reason);
        if (signal) {
          signal.addEventListener('abort', cancel, { once: true });
          if (signal.aborted) cancel();
        }
        this.fallbackNarration = controller;

        return yield* Effect.gen({ self: this }, function* () {
          const fallback = yield* autoIo(() => narrator.create(finalResponse, controller.signal));
          if (fallback.generationError) {
            void this.telemetrySink.recordError(FALLBACK_NARRATION_GENERATION_FAILED_EVENT, fallback.generationError, {
              'narration.fallback_source': fallback.source,
            });
          }
          if (controller.signal.aborted || this.fallbackNarration !== controller || !this.#outputReady)
            return 'interrupted' as const;
          return yield* autoIo(() => this.narration.narrate(fallback.text, 'final', controller.signal));
        }).pipe(
          Effect.catch((error) =>
            Effect.sync(() => {
              if (controller.signal.aborted || !this.#outputReady) return 'interrupted' as const;
              void this.telemetrySink.recordError(FALLBACK_NARRATION_GENERATION_FAILED_EVENT, error, {
                'narration.fallback_source': 'failed',
              });
              this.ui?.notify('Autonomous voice fallback narration failed', 'warning');
              return 'failed' as const;
            }),
          ),
          Effect.ensuring(
            Effect.sync(() => {
              signal?.removeEventListener('abort', cancel);
              if (this.fallbackNarration === controller) this.fallbackNarration = undefined;
            }),
          ),
        );
      }),
    );
  }

  public interruptSpeech(): void {
    this.abortFallbackNarration('Voice interrupted.');
    void this.narration.abortPlayback().catch((error: unknown) => this.ui?.notify(String(error), 'error'));
  }

  public askUserBlocked(blocked: boolean): void {
    this.session?.setModalBlocked(blocked);
  }

  private readonly performShutdown = Effect.fnUntraced(function* (
    this: VoiceWorkerAutoCaptureController,
    ui?: AutoCaptureUi,
  ) {
    this.disposed = true;
    this.activationRevision += 1;
    this.#setState('shuttingDown');
    const session = this.session;
    const disabled = this.disabled;
    const cleanup = session
      ? autoIo(() => session.shutdown())
      : autoIo(() => this.narration.abortPlayback()).pipe(
          Effect.mapError(() => new AutoCaptureError({ message: 'Voice playback abort failed during shutdown.' })),
          Effect.ensuring(this.#resetLocal(ui)),
        );
    yield* cleanup.pipe(
      Effect.andThen(Deferred.await(disabled)),
      Effect.ensuring(Effect.promise(() => this.telemetrySink.shutdown())),
    );
  });

  readonly #enable = Effect.fnUntraced(function* (this: VoiceWorkerAutoCaptureController, ui: AutoCaptureUi) {
    this.activationErrorMessage = undefined;
    const revision = this.activationRevision + 1;
    this.activationRevision = revision;
    this.#setState('starting');
    ui.setIndicator('processing');
    ui.setStatus('voice auto: starting');
    let createdSession: AutonomousVoiceSession | undefined;
    yield* Effect.gen({ self: this }, function* () {
      if (this.dependencies.manualState() !== 'idle')
        throw new Error('Stop manual voice recording before enabling voice auto');
      const config = this.dependencies.loadConfig();
      const autoConfig = config.autoCapture;
      if (!autoConfig) throw new Error('Autonomous voice is not configured in ~/.po/config.yaml');
      this.dependencies.tts.preflight(autoConfig.tts);
      const initial = this.dependencies.admissionAuthority?.();
      const authority = initial && Object.freeze({ ...initial });
      // Hub admission authenticates the original frozen registration by reference.
      const registration = authority?.registration;
      const current = () => {
        if (this.retired || revision !== this.activationRevision || authority?.signal?.aborted) return false;
        if (!this.dependencies.admissionAuthority) return true;
        const live = this.dependencies.admissionAuthority();
        return (
          !!live &&
          !!authority &&
          !!registration &&
          live.ownershipEpoch === authority.ownershipEpoch &&
          live.signal === authority.signal &&
          live.registration === registration
        );
      };
      const { corrector, adjudicator, fallbackNarrator } = yield* autoIo(() =>
        this.dependencies.resolveActivation(autoConfig.model),
      );
      if (revision !== this.activationRevision || this.activationState !== 'starting') return;
      if (!current()) throw new Error('Voice capture authority changed.');
      let captureId: string | undefined;
      this.#fallbackNarrator = fallbackNarrator;
      const clientOptions: VoiceWorkerClientOptions = {
        spoolDirectory: this.dependencies.spoolDirectory ?? defaultSpoolDirectory(),
        canRestart: () => !this.pendingDeactivation && current(),
        onEvent: (event) => createdSession?.receive(event),
        onExhausted: (reason) => createdSession?.workerExhausted(`worker_${reason}`),
      };
      const client = this.dependencies.clientFactory
        ? this.dependencies.clientFactory(clientOptions)
        : defaultClient(clientOptions);
      const revoke = () => createdSession?.revoke();
      createdSession = new AutonomousVoiceSession({
        config,
        client,
        clock: this.dependencies.clock,
        ui,
        authorizeCapture: ({ sessionId, captureId: id }) => {
          if (this.pendingDeactivation || !current()) throw new Error('Voice capture authority changed.');
          captureId = id;
          if (authority && registration)
            this.ticket = Object.freeze({
              ownershipEpoch: authority.ownershipEpoch,
              registration,
              captureSessionId: sessionId,
              deadlineAtMs: Number.POSITIVE_INFINITY,
            });
        },
        deliver: (text, intent, request) => {
          if (this.session !== createdSession || !current() || captureId !== request.captureId)
            throw new Error('Voice admission revoked.');
          const ticket = this.ticket;
          if (
            this.dependencies.admissionAuthority &&
            (!ticket ||
              ticket.captureSessionId !== request.sessionId ||
              this.dependencies.clock.now() >= ticket.deadlineAtMs)
          )
            throw new Error('Voice admission expired.');
          const admission = ticket
            ? this.dependencies.deliver(text, intent, request, ticket)
            : this.dependencies.deliver(text, intent, request);
          // Interrupt admission can wait for the old run, which itself awaits deferred narration.
          if (intent !== 'queuedFollowUp' && admission instanceof Promise) this.narration.supersedeDeferredPlayback();
          return admission;
        },
        narrationReferences: () => this.narration.references(),
        abortPlayback: () => this.narration.abortPlayback(),
        narrateContinuation: (text, signal) =>
          current() ? this.narration.narrate(text, 'clarification', signal) : Promise.resolve('interrupted'),
        ...(adjudicator
          ? {
              adjudicateTranscript: (input, signal) =>
                adjudicator.decide({ ...input, context: this.dependencies.commandContext?.() }, signal),
            }
          : {}),
        ...(corrector
          ? {
              correctTranscript: (transcript: string, signal: AbortSignal) =>
                corrector.correct({ transcript, context: this.dependencies.commandContext?.() }, signal),
            }
          : {}),
        telemetry: this.#telemetry,
        onActivationStateChange: (state) => {
          if (this.session === createdSession && state !== 'disabled') this.#setState(state);
        },
        onNarrationDeferredChange: (deferred) => this.narration.setDeferred(deferred),
        ...(this.dependencies.identityNonceFactory
          ? { identityNonceFactory: this.dependencies.identityNonceFactory }
          : {}),
        onStopped: () => {
          authority?.signal?.removeEventListener('abort', revoke);
          if (this.session === createdSession) void runAuto(this.#resetLocal(ui, createdSession));
        },
      });
      this.session = createdSession;
      authority?.signal?.addEventListener('abort', revoke, { once: true });
      this.narration.activate(
        config,
        fallbackNarrator.compact
          ? { compact: (narrations, signal) => fallbackNarrator.compact!(narrations, signal) }
          : undefined,
      );
      yield* autoIo(() => createdSession!.start());
      if (revision !== this.activationRevision || this.session !== createdSession || this.retired) {
        yield* autoIo(() => createdSession!.shutdown());
      }
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.gen({ self: this }, function* () {
          const error = Cause.squash(cause);
          if (revision !== this.activationRevision) return;
          const message = error instanceof Error ? error.message : String(error);
          this.activationErrorMessage = message.slice(0, 300);
          if (createdSession && this.session === createdSession) {
            const stopped = yield* autoIo(() => createdSession!.shutdown()).pipe(
              Effect.match({ onSuccess: () => true, onFailure: () => false }),
            );
            if (!stopped) {
              // A timed-out caller must leave the session owned until its onStopped callback.
              ui.notify('Autonomous voice cleanup after startup is unconfirmed.', 'error');
              return;
            }
          }
          yield* this.#resetLocal(ui, createdSession);
          ui.notify(message, 'error');
        }),
      ),
    );
  });

  #setState(state: AutoCaptureActivationState): void {
    if (this.activationState === state) return;
    this.activationState = state;
    if (state !== 'active') this.abortFallbackNarration('Autonomous voice is no longer active.');
    if (state === 'disabled') {
      Deferred.doneUnsafe(this.disabled, Effect.void);
      this.disabled = Deferred.makeUnsafe<void, AutoCaptureError>();
      this.pendingDeactivation = undefined;
      this.ticket = undefined;
    }
    this.dependencies.onActivationStateChange?.(state);
  }

  readonly #resetLocal = Effect.fnUntraced(function* (
    this: VoiceWorkerAutoCaptureController,
    ui?: AutoCaptureUi,
    expectedSession?: AutonomousVoiceSession,
  ) {
    if (this.session !== expectedSession) return;
    this.abortFallbackNarration('Autonomous voice session ended.');
    const failure = yield* autoIo(() => this.narration.deactivate()).pipe(
      Effect.match({
        onSuccess: () => expectedSession?.cleanupError,
        onFailure: () => new AutoCaptureError({ message: 'Voice narration deactivation failed.' }),
      }),
    );
    if (this.session !== expectedSession) return;
    if (failure) {
      this.activationErrorMessage = failure.message;
      this.#setState('shuttingDown');
      Deferred.doneUnsafe(this.disabled, Effect.fail(new AutoCaptureError({ message: failure.message })));
      return;
    }
    this.session = undefined;
    this.#fallbackNarrator = undefined;
    ui?.setIndicator(undefined);
    ui?.setStatus(undefined);
    this.#setState('disabled');
  });

  private abortFallbackNarration(message: string): void {
    const fallback = this.fallbackNarration;
    this.fallbackNarration = undefined;
    if (!fallback || fallback.signal.aborted) return;
    const error = new Error(message);
    error.name = 'AbortError';
    fallback.abort(error);
  }
}
