import { Cause, Context, Deferred, Effect, Queue, Result, Scheduler } from 'effect';

import { ClientCaptureActivityLifecycle, type SpeechPresenceDetector } from '../types/clientCaptureActivity';
import {
  type VoiceMediaCapabilities,
  type VoiceMediaCapture,
  type VoiceMediaClientEvent,
  type VoiceMediaConnectResult,
  type VoiceMediaDevice,
  type VoiceMediaPlayback,
  type VoiceMediaPlaybackResult,
  type VoiceMediaTransport,
} from '../types/clientMedia';
import type { BrowserRealtimeOptions, RealtimeBinding, RealtimeBrowserState } from '../types/realtime';
import {
  rethrowVoiceCause,
  voiceBoundaryCause,
  VoiceBoundaryFailure,
  voiceBoundaryFailure,
  voiceErrorFailure,
  voiceFailureError,
  VoiceRefusal,
} from './voiceBoundaryFailure';

const RECONNECT_DELAY_MS = 2_000;
/**
 * The server holds a media lease for 15 seconds, so waiting longer than that only delays taking
 * over from an owner that went away. Backing off keeps a second tab from polling every 2 seconds.
 */
const MAX_RECONNECT_DELAY_MS = 16_000;
const MAX_CONNECTION_ID_LENGTH = 200;
const MAX_PENDING_REALTIME_POSTS = 128;
const MAX_PENDING_PCM_BYTES = 2 * 1024 * 1024;
const CONFLICT_STATUS = 409;

function cancelResponseBody(response: Response | undefined): void {
  try {
    void response?.body?.cancel().catch(() => undefined);
  } catch {
    // Injected transports may expose a nonstandard response body.
  }
}

/** Keep the caller's transport signal identity; the deadline interrupts our wait and cleans up late bodies. */
export async function boundedControlRequest<T>(
  input: string,
  init: RequestInit,
  deadlineMs: number,
  consume: (response: Response) => Promise<T> | T,
  parentSignal: AbortSignal | undefined,
  transport: (input: string, init: RequestInit) => Promise<Response>,
): Promise<T> {
  const request = Effect.gen(function* () {
    const response = yield* Effect.callback<Response, VoiceBoundaryFailure>((resume, signal) => {
      try {
        // DOM and React Native declare different onabort types for the same fetch signal.
        transport(input, { ...init, signal: (parentSignal ?? signal) as unknown as RequestInit['signal'] }).then(
          (result) => {
            if (signal.aborted) cancelResponseBody(result);
            else resume(Effect.succeed(result));
          },
          (reason: unknown) => resume(Effect.fail(voiceBoundaryFailure(reason))),
        );
      } catch (error) {
        resume(Effect.fail(voiceBoundaryFailure(error)));
      }
    });
    return yield* Effect.tryPromise({
      try: () => Promise.resolve(consume(response)),
      catch: voiceBoundaryFailure,
    }).pipe(Effect.onInterrupt(() => Effect.sync(() => cancelResponseBody(response))));
  }).pipe(
    Effect.timeoutOrElse({
      duration: deadlineMs,
      orElse: () => Effect.fail(new VoiceRefusal({ message: 'Voice media control request timed out.' })),
    }),
  );
  try {
    return await Effect.runPromiseWith(Context.empty())(request, { signal: parentSignal });
  } catch (error) {
    if (parentSignal?.aborted)
      throw parentSignal.reason ?? new DOMException('Voice media control request was aborted.', 'AbortError');
    throw voiceBoundaryCause(error);
  }
}
function isConflict(failure: unknown): boolean {
  const error = voiceBoundaryCause(failure);
  return error instanceof Error && 'status' in error && error.status === CONFLICT_STATUS;
}

type Acquisition = Required<Pick<RealtimeBinding, 'acquisitionToken' | 'retirementGeneration'>>;
export type VoiceMediaNegotiation = Readonly<
  Pick<
    VoiceMediaConnectResult,
    'registrationGeneration' | 'terminalDeviceRelease' | 'capabilities' | 'obligations' | 'outputSuppressed'
  >
>;
export interface CancellableMediaDevice extends VoiceMediaDevice {
  startCapture(
    onPcm: Parameters<VoiceMediaDevice['startCapture']>[0],
    signal?: AbortSignal,
  ): Promise<VoiceMediaCapture>;
  releaseCapture?(): Promise<void>;
}
export interface ContactAwareMediaTransport extends VoiceMediaTransport {
  /** Send through negotiated control V2 on the original lease. Resolve only on confirmed recovery. */
  recoverRelease?(
    clientId: string,
    connectionId: string,
    input: Acquisition & {
      action: 'recoverRelease';
      obligation: 'device' | 'provider';
      hardwareReleased: true;
      peerClosed?: true;
    },
  ): Promise<void>;
  /** Notify the watchdog after successful heartbeats hidden inside a push wait. */
  nextEvent(
    clientId: string,
    connectionId: string,
    after: number,
    signal: AbortSignal,
    onHostContact?: () => void,
  ): Promise<VoiceMediaClientEvent | undefined>;
}
class MicrophoneAudioWatch {
  #timer?: ReturnType<typeof setTimeout>;
  public constructor(private readonly stalled: () => void) {}
  public arm(): void {
    this.clear();
    this.#timer = setTimeout(this.stalled, 10_000);
  }
  public clear(): void {
    clearTimeout(this.#timer);
  }
}
interface RealtimeBrowserSession {
  start(signal?: AbortSignal): Promise<void>;
  setOutputSuppressed?(suppressed: boolean): void;
  send(event: string): void;
  mute(muted: boolean): void;
  interruptSpeech(): void;
  close(): void | Promise<void>;
}

export type RealtimeBrowserSessionFactory = (
  options: BrowserRealtimeOptions & { signal?: AbortSignal; outputSuppressed?: boolean },
) => RealtimeBrowserSession;

export type VoiceMediaClientConnectionState = 'connecting' | 'connected' | 'conflict' | 'disconnected';

export type VoiceMediaClientDiagnostic = Readonly<{
  code: 'capability_refresh_failed';
  owner: 'voiceMediaClient';
  stage: 'prepare_capabilities';
}>;

function playbackFailure(playbackId: string, error: unknown): VoiceMediaPlaybackResult {
  const failure = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  return { playbackId, outcome: 'failed', error: failure };
}

function snapshotCapabilities(capabilities: VoiceMediaCapabilities): VoiceMediaCapabilities {
  return { ...capabilities };
}

function capabilitiesMatch(left: VoiceMediaCapabilities, right: VoiceMediaCapabilities): boolean {
  return (
    left.capture === right.capture &&
    left.playback === right.playback &&
    left.streamedPlayback === right.streamedPlayback &&
    left.captureActivity === right.captureActivity &&
    left.autonomousOrchestration === right.autonomousOrchestration &&
    left.playbackDucking === right.playbackDucking &&
    left.terminalDeviceRelease === right.terminalDeviceRelease &&
    left.outputSuppression === right.outputSuppression &&
    left.realtime === right.realtime
  );
}

// Browser/native lifecycle methods are synchronous entry points. The page lease owns
// this dependency-free program; teardown interrupts its scoped consumers.
// Dispatch ordered jobs on microtasks, matching the browser callbacks they replace.
const runClient = Effect.runPromiseWith(Context.make(Scheduler.Scheduler, new Scheduler.MixedScheduler('sync')));
function mediaError(failure: unknown): Error {
  const error = voiceBoundaryCause(failure);
  return error instanceof Error ? error : new Error(String(error));
}
function mediaIo<A>(operation: (signal: AbortSignal) => Promise<A>) {
  return Effect.tryPromise({ try: operation, catch: voiceErrorFailure });
}

type MediaJob = Effect.Effect<void>;
const orderedConsumer = Effect.fnUntraced(function* (capacity: number) {
  const queue = yield* Effect.acquireRelease(Queue.bounded<MediaJob>(capacity), Queue.shutdown);
  yield* Effect.forkScoped(Effect.forever(Effect.flatten(Queue.take(queue))), { startImmediately: true });
  return queue;
});

export class VoiceMediaClient {
  private readonly abortController = new AbortController();
  private capture: VoiceMediaCapture | undefined;
  private captureId: string | undefined;
  #advertisedCapabilities: VoiceMediaCapabilities | undefined;
  private captureGeneration = 0;
  private speechDetector: SpeechPresenceDetector | undefined;
  private activityLifecycle: ClientCaptureActivityLifecycle | undefined;
  private playbackOwner: Readonly<{ actorId: string }> | undefined;
  private output: { playbackId: string; stop: (reason: 'stopped' | 'aborted') => void } | undefined;
  #playback: VoiceMediaPlayback | undefined;
  private audioUploads: Queue.Queue<MediaJob> | undefined;
  #audioUploadError: Error | undefined;
  private activeConnectionId: string | undefined;
  private connectionAttempt = 0;
  private ownershipError: Error | undefined;
  private connection = Deferred.makeUnsafe<{ clientId: string; connectionId: string }, Error>();
  private failAttempt: ((error: Error) => void) | undefined;
  private runOperation: Promise<void> | undefined;
  private realtime: RealtimeBrowserSession | undefined;
  private binding: RealtimeBinding | undefined;
  private realtimeActivationId: string | undefined;
  private realtimeGeneration = 0;
  private realtimePosts: Queue.Queue<MediaJob> | undefined;
  private pendingRealtimePosts = 0;
  #negotiation?: VoiceMediaNegotiation;
  #daily?: Acquisition & { captureId: string };
  #live?: Acquisition;
  #captureController?: AbortController;
  #captureGrant?: Promise<VoiceMediaCapture>;
  #captureStop?: Promise<void>;
  #audioWatch?: MicrophoneAudioWatch;
  #liveController?: AbortController;
  #liveStart?: Promise<void>;
  #liveRelease?: Promise<void>;
  #dailyRelease?: Promise<void>;
  #liveWatch?: ReturnType<typeof setTimeout>;
  #suppressed = false;
  #retry?: { generation: number; send: () => Promise<void> };
  private listeningChanged = Deferred.makeUnsafe<boolean>();
  private captureEnded = Deferred.makeUnsafe<void>();
  private stopping?: Promise<void>;

  readonly #createRealtimeSession?: RealtimeBrowserSessionFactory;
  readonly #device: CancellableMediaDevice;
  readonly #onRealtimeEvent?: (event: string) => void;
  /** The activation whose replacement call the host announced but has not started. */
  #moving?: string;
  readonly #onRealtimeSend?: (event: string) => void;
  public constructor(
    private readonly clientId: string,
    private readonly connectionId: string,
    private readonly transport: ContactAwareMediaTransport,
    device: CancellableMediaDevice,
    private readonly onConnectionState: (state: VoiceMediaClientConnectionState, error?: unknown) => void = () =>
      undefined,
    /** `interrupted` marks a close the connection forced, such as a displaced lease, rather than an intentional end. */
    private readonly onRealtimeState: (state: RealtimeBrowserState | undefined, interrupted?: boolean) => void = () =>
      undefined,
    createRealtimeSession?: RealtimeBrowserSessionFactory,
    private readonly onOpenSession?: (sessionId: string) => void,
    private readonly onApprovalChanged?: () => void,
    private readonly onDiagnostic?: (diagnostic: VoiceMediaClientDiagnostic) => void,
    onRealtimeEvent?: (event: string) => void,
    onRealtimeSend?: (event: string) => void,
  ) {
    this.#createRealtimeSession = createRealtimeSession;
    this.#onRealtimeEvent = onRealtimeEvent;
    this.#onRealtimeSend = onRealtimeSend;
    this.#device = device;
  }

  public get negotiation(): VoiceMediaNegotiation | undefined {
    return this.#negotiation;
  }
  public get registrationGeneration(): number | undefined {
    return this.#negotiation?.registrationGeneration;
  }
  #capabilities(): VoiceMediaCapabilities {
    const caps = snapshotCapabilities(this.#device.capabilities);
    if (this.transport.deviceReleased && caps.terminalDeviceRelease !== false) caps.terminalDeviceRelease = true;
    else delete caps.terminalDeviceRelease;
    return caps;
  }
  #acquisition(event: Partial<Acquisition>): Acquisition | undefined {
    if (!this.#negotiation?.terminalDeviceRelease) return;
    const { acquisitionToken, retirementGeneration } = event;
    if (
      !acquisitionToken ||
      typeof retirementGeneration !== 'number' ||
      retirementGeneration < 1 ||
      !Number.isSafeInteger(retirementGeneration)
    )
      throw new Error('Missing Voice acquisition proof.');
    return { acquisitionToken, retirementGeneration };
  }
  // Retry only physically completed releases on the original lease.
  async #confirm(proof: Acquisition, connectionId: string, send: () => Promise<void>, live = false): Promise<void> {
    try {
      await send();
    } catch (error) {
      const { retirementGeneration, acquisitionToken } = proof;
      const caps = this.#negotiation?.capabilities;
      const recover = this.transport.recoverRelease?.bind(this.transport);
      if (!isConflict(error) && caps?.controlV2 && caps.releaseRecovery && recover) {
        // A closed Live peer proves only client_peer_close, never server_hangup.
        let released = false;
        const retry = async () => {
          const input = {
            action: 'recoverRelease',
            retirementGeneration,
            acquisitionToken,
            hardwareReleased: true,
            ...(live ? { peerClosed: true as const } : {}),
          } as const;
          if (!released) await recover(this.clientId, connectionId, { ...input, obligation: 'device' });
          released = true;
          if (live) await recover(this.clientId, connectionId, { ...input, obligation: 'provider' });
        };
        try {
          await retry();
          return;
        } catch (failure) {
          this.#retry = { generation: retirementGeneration, send: retry };
          throw failure;
        }
      }
      this.#retry = { generation: retirementGeneration, send };
      throw error;
    }
  }
  public async recoverRelease(retirementGeneration: number): Promise<boolean> {
    const retry = this.#retry;
    if (!retry || retry.generation !== retirementGeneration) return false;
    await retry.send();
    if (this.#retry === retry) this.#retry = undefined;
    return true;
  }
  #hostContact(): void {
    if (!this.realtimeActivationId) return;
    clearTimeout(this.#liveWatch);
    this.#liveWatch = setTimeout(() => {
      this.closeRealtime(true);
      this.failAttempt?.(new Error('Voice host contact expired.'));
    }, 15_000);
  }
  public start(owner?: Readonly<{ actorId: string }>): void {
    if (!this.runOperation) this.playbackOwner = owner;
    this.onConnectionState('connecting');
    this.runOperation ??= runClient(this.run(), { signal: this.abortController.signal }).catch((error: unknown) => {
      if (!this.abortController.signal.aborted) this.onConnectionState('disconnected', voiceBoundaryCause(error));
    });
  }

  /** Returns the lease ID of the successful attempt, not the page's base connection ID. */
  public waitForConnection(): Promise<{ clientId: string; connectionId: string }> {
    if (this.ownershipError) return Promise.reject(this.ownershipError);
    if (!this.abortController.signal.aborted && this.activeConnectionId !== undefined)
      return Promise.resolve({ clientId: this.clientId, connectionId: this.activeConnectionId });
    if (this.abortController.signal.aborted) return Promise.reject(new Error('Voice media client is closed.'));
    return runClient(
      Deferred.await(this.connection).pipe(
        Effect.timeoutOrElse({
          duration: 10_000,
          orElse: () => Effect.fail(new VoiceRefusal({ message: 'The requesting browser did not connect to Voice.' })),
        }),
      ),
    ).catch(rethrowVoiceCause);
  }

  public get listening(): boolean {
    return this.capture !== undefined;
  }

  public waitForListening(): Promise<boolean> {
    if (this.listening) return Promise.resolve(true);
    if (this.abortController.signal.aborted) return Promise.resolve(false);
    return runClient(Deferred.await(this.listeningChanged));
  }

  /** Resolves once no capture is open, after the host acknowledged a stop it asked for. */
  public waitForCaptureEnd(): Promise<void> {
    if (this.captureId === undefined || this.abortController.signal.aborted) return Promise.resolve();
    return runClient(Deferred.await(this.captureEnded));
  }

  public stop(closeDevice = true): Promise<void> {
    return (this.stopping ??= runClient(
      Effect.gen({ self: this }, function* () {
        this.closeRealtime();
        this.abortController.abort();
        Deferred.doneUnsafe(
          this.connection,
          Effect.fail(new VoiceRefusal({ message: 'Voice media client is closed.' })),
        );
        if (this.runOperation) yield* Effect.ignore(mediaIo(() => this.runOperation!));
        this.audioUploads = undefined;
        this.realtimePosts = undefined;
        this.failAttempt = undefined;
        const released = yield* Effect.result(this.#releaseMedia(closeDevice));
        const connectionId = this.activeConnectionId;
        if (connectionId !== undefined)
          yield* Effect.ignore(mediaIo(() => this.transport.disconnect(this.clientId, connectionId)));
        this.activeConnectionId = undefined;
        this.#advertisedCapabilities = undefined;
        this.#negotiation = undefined;
        this.#resolveListening(false);
        this.#resolveCaptureEnd();
        this.onConnectionState('disconnected');
        if (Result.isFailure(released)) return yield* Effect.fail(released.failure);
      }),
    ).catch(rethrowVoiceCause));
  }

  private run() {
    return Effect.gen({ self: this }, function* () {
      let reconnectDelay = RECONNECT_DELAY_MS;
      while (!this.abortController.signal.aborted) {
        let connectionId = this.#nextConnectionId();
        const advertised = this.#capabilities();
        const attempt = Effect.gen({ self: this }, function* () {
          const connected = yield* Effect.callback<VoiceMediaConnectResult, Error>((resume, signal) => {
            this.transport.connect(this.clientId, connectionId, advertised).then(
              (result) => {
                if (signal.aborted)
                  void this.transport
                    .disconnect(this.clientId, result.mediaConnectionId ?? connectionId)
                    .catch(() => undefined);
                else resume(Effect.succeed(result));
              },
              (error: unknown) => resume(Effect.fail(mediaError(error))),
            );
          });
          connectionId = connected.mediaConnectionId ?? connectionId;
          this.activeConnectionId = connectionId;
          const { registrationGeneration, capabilities, obligations, outputSuppressed } = connected;
          const terminalDeviceRelease =
            advertised.terminalDeviceRelease === true && connected.terminalDeviceRelease === true;
          if (terminalDeviceRelease && !connected.acquisitionToken)
            return yield* Effect.fail(new VoiceRefusal({ message: 'Missing Voice lease proof.' }));
          this.#negotiation = Object.freeze({
            registrationGeneration,
            capabilities,
            obligations,
            outputSuppressed,
            terminalDeviceRelease,
          });
          this.#advertisedCapabilities = advertised;
          reconnectDelay = RECONNECT_DELAY_MS;
          this.onConnectionState('connected');
          Deferred.doneUnsafe(this.connection, Effect.succeed({ clientId: this.clientId, connectionId }));
          this.connection = Deferred.makeUnsafe();
          this.pendingRealtimePosts = 0;
          this.realtimePosts = yield* orderedConsumer(MAX_PENDING_REALTIME_POSTS);
          // A PCM16 sample costs at least two bytes. Reserve one slot for the drain barrier.
          this.audioUploads = yield* orderedConsumer(MAX_PENDING_PCM_BYTES / 2 + 1);
          yield* Effect.forkScoped(this.#prepareCapabilities(connectionId, advertised), { startImmediately: true });
          const failed = Deferred.makeUnsafe<never, Error>();
          this.failAttempt = (error) => {
            Deferred.doneUnsafe(failed, Effect.fail(voiceFailureError(error)));
          };
          const events = Effect.gen({ self: this }, function* () {
            let cursor = connected.cursor;
            while (true) {
              const event = yield* mediaIo((signal) =>
                this.transport.nextEvent(this.clientId, connectionId, cursor, signal, () => {
                  if (!signal.aborted && this.activeConnectionId === connectionId) this.#hostContact();
                }),
              );
              this.#hostContact();
              if (event === undefined) continue;
              cursor = event.sequence;
              yield* this.#handle(event, connectionId);
            }
          });
          // One failure listener for the entire lease, not one retained reaction per poll.
          yield* Effect.forkScoped(
            events.pipe(Effect.catchCause((cause) => Deferred.fail(failed, mediaError(Cause.squash(cause))))),
            { startImmediately: true },
          );
          return yield* Deferred.await(failed);
        });
        const result = yield* Effect.result(Effect.scoped(attempt));
        this.failAttempt = undefined;
        this.realtimePosts = undefined;
        this.audioUploads = undefined;
        if (Result.isSuccess(result)) return;
        const error = voiceFailureError(result.failure);
        Deferred.doneUnsafe(this.connection, Effect.fail(error));
        this.connection = Deferred.makeUnsafe();
        if (isConflict(error)) {
          this.ownershipError = error;
          this.onConnectionState('conflict', error);
        }
        this.closeRealtime(isConflict(error));
        const released = yield* Effect.result(this.#releaseMedia());
        if (this.activeConnectionId === connectionId) {
          yield* Effect.ignore(mediaIo(() => this.transport.disconnect(this.clientId, connectionId)));
          this.activeConnectionId = undefined;
          this.#advertisedCapabilities = undefined;
          this.#negotiation = undefined;
        }
        if (Result.isFailure(released)) return yield* Effect.fail(released.failure);
        if (isConflict(error)) return;
        yield* Effect.sleep(reconnectDelay);
        reconnectDelay = Math.min(reconnectDelay * 2, MAX_RECONNECT_DELAY_MS);
      }
    });
  }

  #prepareCapabilities(connectionId: string, advertised: VoiceMediaCapabilities) {
    return Effect.gen({ self: this }, function* () {
      if (this.#device.prepare) yield* mediaIo(() => this.#device.prepare!());
      if (this.activeConnectionId !== connectionId) return;
      const prepared = this.#capabilities();
      if (capabilitiesMatch(advertised, prepared) || !this.transport.refreshCapabilities) return;
      yield* mediaIo(() => this.transport.refreshCapabilities!(this.clientId, connectionId, prepared));
      if (this.activeConnectionId === connectionId) this.#advertisedCapabilities = prepared;
    }).pipe(
      Effect.catch((error) =>
        Effect.sync(() => {
          if (this.activeConnectionId !== connectionId) return;
          if (isConflict(error)) {
            this.failAttempt?.(error);
            return;
          }
          // Retain the last confirmed #advertisedCapabilities so later reconciliation can retry
          // without adding a retry loop or reconnect storm.
          this.#reportDiagnostic({
            code: 'capability_refresh_failed',
            owner: 'voiceMediaClient',
            stage: 'prepare_capabilities',
          });
        }),
      ),
    );
  }

  #reportDiagnostic(diagnostic: VoiceMediaClientDiagnostic): void {
    const onDiagnostic = this.onDiagnostic;
    if (!onDiagnostic) return;
    try {
      const result: unknown = onDiagnostic(diagnostic);
      if (result instanceof Promise) void result.catch(() => undefined);
    } catch {
      // Diagnostic reporting must never disrupt an active media connection.
    }
  }

  #handle(event: VoiceMediaClientEvent, connectionId: string) {
    const { onOpenSession, onApprovalChanged } = this;
    return Effect.gen({ self: this }, function* () {
      switch (event.type) {
        case 'realtime-start':
          yield* this.#startRealtime(event.activationId, connectionId, event.muted === true, event);
          return;
        case 'realtime-stop':
          if (
            this.realtimeActivationId === event.activationId &&
            this.binding?.callGenerationId === event.callGenerationId
          )
            this.closeRealtime(false, event);
          else if (!event.moving && this.#moving === event.activationId) this.closeRealtime();
          return;
        case 'realtime-control':
          if (
            this.realtimeActivationId !== event.activationId ||
            this.binding?.callGenerationId !== event.callGenerationId
          )
            return;
          if (event.action === 'mute') this.realtime?.mute(true);
          else if (event.action === 'unmute') this.realtime?.mute(false);
          else if (event.action === 'interrupt') this.realtime?.interruptSpeech();
          else {
            this.#suppressed = event.action === 'silenceOutput';
            this.realtime?.setOutputSuppressed?.(this.#suppressed);
          }
          return;
        case 'realtime-send':
          if (
            this.realtimeActivationId !== event.activationId ||
            this.binding?.callGenerationId !== event.callGenerationId
          )
            return;
          // Check before forwarding any part of a mixed batch to the browser session.
          if (
            event.messages.length !== 1 &&
            event.messages.some((message) => {
              try {
                return JSON.parse(message)?.kind === 'approval_readback';
              } catch {
                return false;
              }
            })
          )
            return;
          for (const message of event.messages) {
            if (!this.realtime) continue;
            this.realtime.send(message);
            this.#onRealtimeSend?.(message);
          }
          return;
        case 'approval-changed':
          if (
            this.realtime &&
            this.realtimeActivationId === event.activationId &&
            event.callGenerationId &&
            this.binding?.callGenerationId === event.callGenerationId
          )
            onApprovalChanged?.();
          return;
        case 'open-session':
          if (
            this.realtimeActivationId === event.activationId &&
            this.binding?.callGenerationId === event.callGenerationId
          )
            onOpenSession?.(event.sessionId);
          return;
        case 'capture-start':
          this.closeRealtime();
          if (this.#liveRelease) yield* mediaIo(() => this.#liveRelease!);
          if (this.captureId) yield* this.#finishCapture(this.captureId, connectionId, false);
          yield* Effect.forkScoped(
            this.#startCapture(event, connectionId).pipe(
              Effect.catchCause((cause) =>
                Effect.sync(() => {
                  if (!Cause.hasInterrupts(cause)) this.failAttempt?.(mediaError(Cause.squash(cause)));
                }),
              ),
            ),
            { startImmediately: true },
          );
          return;
        case 'capture-stop':
          if (this.captureId === event.captureId) yield* this.#finishCapture(event.captureId, connectionId, true);
          return;
        case 'capture-abort':
          if (event.terminalDeviceRelease && this.#negotiation?.terminalDeviceRelease) {
            if (
              this.#daily &&
              event.captureId === this.#daily.captureId &&
              event.retirementGeneration === this.#daily.retirementGeneration
            )
              yield* this.#releaseMedia(false);
            return;
          }
          if (this.captureId === event.captureId) yield* this.#finishCapture(event.captureId, connectionId, false);
          return;
        case 'playback-start':
          this.closeRealtime();
          yield* this.#startPlayback(event, connectionId);
          return;
        case 'playback-stop':
        case 'playback-abort':
          if (event.playbackId !== this.output?.playbackId || this.realtime) return;
          this.stopOutput(event.type === 'playback-stop' ? 'stopped' : 'aborted');
          return;
      }
    });
  }

  /** The host fences the authenticated session. This client owns one device; the
   * media lease and output object distinguish reconnects and even reused IDs. */
  public capturePlayback(
    owner: Readonly<{ actorId: string }> | undefined,
    input: {
      actorId: string;
      clientRequestId: string;
      submissionKind: string;
    },
  ): (() => void) | undefined {
    const output = this.output;
    const lease = this.activeConnectionId;
    const generation = this.realtimeGeneration;
    if (
      !output ||
      !lease ||
      !input.actorId ||
      !owner ||
      owner !== this.playbackOwner ||
      input.actorId !== owner.actorId ||
      !input.clientRequestId ||
      input.submissionKind !== 'ordinary_submit'
    )
      return;
    return () => {
      if (
        this.abortController.signal.aborted ||
        lease !== this.activeConnectionId ||
        generation !== this.realtimeGeneration ||
        output !== this.output
      )
        return;
      // Consume before stopping: duplicate acks (including receipt recovery) are inert.
      this.stopOutput('stopped');
    };
  }

  private stopOutput(reason: 'stopped' | 'aborted'): void {
    const output = this.output;
    this.output = undefined;
    output?.stop(reason);
  }

  public muteRealtime(muted: boolean): void {
    this.realtime?.mute(muted);
  }

  public interruptRealtime(): void {
    this.realtime?.interruptSpeech();
  }

  public endRealtime(): void {
    this.closeRealtime();
  }

  #startRealtime(
    activationId: string,
    connectionId: string,
    muted: boolean,
    event: Extract<VoiceMediaClientEvent, { type: 'realtime-start' }>,
  ) {
    this.#moving = undefined;
    this.closeRealtime();
    const generation = ++this.realtimeGeneration;
    const controller = new AbortController();
    this.#liveController = controller;
    this.#live = this.#acquisition(event);
    this.#suppressed = event.outputSuppressed === true;
    this.realtimeActivationId = activationId;
    this.#hostContact();
    const { callGenerationId, protocol, controlTransport } = event;
    const binding = { callGenerationId, protocol, controlTransport };
    this.binding = binding;
    return Effect.forkScoped(
      Effect.gen({ self: this }, function* () {
        yield* this.#releaseMedia(false);
        if (!this.#isCurrentRealtime(activationId, connectionId, generation)) return;
        const { realtimeNegotiate, realtimeEvent, realtimeState } = this.transport;
        if (realtimeNegotiate === undefined || realtimeEvent === undefined || realtimeState === undefined)
          return yield* Effect.fail(new VoiceRefusal({ message: 'Realtime browser transport is unavailable.' }));
        let session!: RealtimeBrowserSession;
        if (!this.#createRealtimeSession)
          return yield* Effect.fail(new VoiceRefusal({ message: 'Realtime media device is unavailable.' }));
        session = this.#createRealtimeSession({
          ...binding,
          signal: controller.signal,
          outputSuppressed: this.#suppressed,
          ...(event.exactReadbackCorrelation === true ? { exactReadbackCorrelation: true } : {}),
          muted,
          negotiate: async (sdp, signal) => {
            const current = () =>
              !signal.aborted &&
              !controller.signal.aborted &&
              this.#isCurrentRealtime(activationId, connectionId, generation);
            if (!current()) throw new VoiceRefusal({ message: 'Voice negotiation expired.' });
            const answer = await realtimeNegotiate.call(
              this.transport,
              this.clientId,
              connectionId,
              activationId,
              sdp,
              signal,
              binding,
            );
            if (!current()) throw new VoiceRefusal({ message: 'Voice negotiation expired.' });
            this.#hostContact();
            return answer;
          },
          onEvent: (event) => {
            if (this.realtime !== session || !this.#isCurrentRealtime(activationId, connectionId, generation)) return;
            this.#onRealtimeEvent?.(event);
            this.#enqueueRealtimePost(generation, () =>
              realtimeEvent.call(this.transport, this.clientId, connectionId, activationId, event, binding),
            );
          },
          onState: (state) => {
            if (this.realtime !== session || !this.#isCurrentRealtime(activationId, connectionId, generation)) return;
            if (state.connection === 'closed' || state.connection === 'failed') {
              this.closeRealtime(true);
              if (state.connection === 'failed') this.onRealtimeState(state);
              return;
            }
            // Live has no PCM playback ID. Scope suppression to one speaking interval.
            if (!state.speaking) this.output = undefined;
            else this.output ??= { playbackId: activationId, stop: () => session.interruptSpeech() };
            this.onRealtimeState(state);
            this.#enqueueRealtimePost(generation, () =>
              realtimeState.call(this.transport, this.clientId, connectionId, activationId, state, binding),
            );
          },
        });
        this.realtime = session;
        if (this.#suppressed) session.setOutputSuppressed?.(true);
        yield* mediaIo(() => (this.#liveStart = session.start(controller.signal)));
      }).pipe(Effect.catchCause((cause) => Effect.sync(() => this.failRealtime(generation, Cause.squash(cause))))),
      { startImmediately: true },
    );
  }

  private closeRealtime(interrupted = false, stop?: { moving?: true; muted?: boolean }): void {
    const session = this.realtime;
    const activationId = this.realtimeActivationId;
    if (session === undefined && activationId === undefined) {
      if (this.#moving === undefined) return;
      this.#moving = undefined;
      this.onRealtimeState(undefined, interrupted);
      return;
    }
    const connectionId = this.activeConnectionId;
    this.realtime = undefined;
    this.realtimeActivationId = undefined;
    const binding = this.binding;
    this.binding = undefined;
    this.output = undefined;
    this.realtimeGeneration += 1;
    clearTimeout(this.#liveWatch);
    const proof = this.#live;
    const grant = this.#liveStart;
    const previous = this.#liveRelease;
    this.#live = undefined;
    this.#liveStart = undefined;
    this.#liveController?.abort();
    this.#liveController = undefined;
    // A terminal report must survive interruption of the ordinary event queue.
    const release = (async () => {
      const close = (async () => session?.close())();
      const results = await Promise.allSettled([previous, close, grant]);
      const failed = results.slice(0, 2).some((result) => result.status === 'rejected');
      if (activationId && connectionId && this.transport.realtimeState) {
        const state: RealtimeBrowserState = {
          connection: 'closed',
          listening: false,
          speaking: false,
          muted: false,
          ...(proof
            ? {
                ...proof,
                hardwareReleased: !failed,
                peerClosed: !failed,
                ...(failed ? { teardownError: 'Live shutdown failed.' } : {}),
              }
            : {}),
        };
        const send = () => this.transport.realtimeState!(this.clientId, connectionId, activationId, state, binding);
        if (proof && !failed) await this.#confirm(proof, connectionId, send, true);
        else await send().catch(() => undefined);
      }
      if (failed) throw new Error('Live shutdown failed.');
    })();
    this.#liveRelease = release;
    void release.catch((error) => this.failAttempt?.(mediaError(error)));
    this.#moving = stop?.moving ? activationId : undefined;
    this.onRealtimeState(
      this.#moving === undefined
        ? undefined
        : { connection: 'connecting', listening: false, speaking: false, muted: stop?.muted === true },
      interrupted,
    );
  }

  #isCurrentRealtime(activationId: string, connectionId: string, generation: number): boolean {
    return (
      this.realtimeGeneration === generation &&
      this.realtimeActivationId === activationId &&
      this.activeConnectionId === connectionId &&
      !this.abortController.signal.aborted
    );
  }

  #enqueueRealtimePost(generation: number, operation: () => Promise<void>): void {
    if (this.pendingRealtimePosts >= MAX_PENDING_REALTIME_POSTS) {
      this.failRealtime(generation, new Error('Realtime browser event queue exceeded its limit.'));
      return;
    }
    this.pendingRealtimePosts += 1;
    const post = Effect.suspend(() => {
      return generation !== this.realtimeGeneration ? Effect.void : mediaIo(operation);
    }).pipe(
      Effect.catch((error) => Effect.sync(() => this.failRealtime(generation, error))),
      Effect.ensuring(
        Effect.sync(() => {
          this.pendingRealtimePosts -= 1;
        }),
      ),
    );
    if (!this.realtimePosts || !Queue.offerUnsafe(this.realtimePosts, post)) {
      this.pendingRealtimePosts -= 1;
      this.failRealtime(generation, new Error('Realtime browser event queue closed.'));
    }
  }

  private failRealtime(generation: number, failure: unknown): void {
    const error = voiceBoundaryCause(failure);
    if (generation !== this.realtimeGeneration) return;
    this.closeRealtime();
    this.onRealtimeState({
      connection: 'failed',
      listening: false,
      speaking: false,
      muted: false,
      error: error instanceof Error ? error.message : String(error),
    });
    this.failAttempt?.(error instanceof Error ? error : new Error(String(error)));
  }

  #startCapture(event: Extract<VoiceMediaClientEvent, { type: 'capture-start' }>, connectionId: string) {
    return Effect.gen({ self: this }, function* () {
      const { captureId, configuration } = event;
      const proof = this.#acquisition(event);
      this.#daily = proof ? { ...proof, captureId } : undefined;
      this.#dailyRelease = undefined;
      const controller = new AbortController();
      this.#captureController = controller;
      this.#captureStop = undefined;
      this.#captureGrant = undefined;
      const generation = ++this.captureGeneration;
      this.captureId = captureId;
      this.#audioUploadError = undefined;
      const watch = new MicrophoneAudioWatch(() => {
        if (generation === this.captureGeneration && !controller.signal.aborted)
          this.failAttempt?.(new VoiceRefusal({ message: 'Microphone stopped delivering audio.' }));
      });
      this.#audioWatch = watch;
      let pendingPcmBytes = 0;
      const speechDetector =
        configuration.activityControl === 'client' ? this.#device.createSpeechPresenceDetector?.() : undefined;
      const activityLifecycle =
        configuration.activityControl === 'client' && speechDetector !== undefined
          ? new ClientCaptureActivityLifecycle(configuration.endpointSilenceMs)
          : undefined;
      this.speechDetector = speechDetector;
      this.activityLifecycle = activityLifecycle;
      const uploads = this.audioUploads!;
      const acquired = yield* Effect.result(
        mediaIo(
          () =>
            (this.#captureGrant = this.#device.startCapture((pcm, speechAnalysis) => {
              if (generation !== this.captureGeneration || this.captureId !== captureId) return;
              if (this.#audioUploadError !== undefined) return;
              if (pcm.byteLength === 0 || controller.signal.aborted) return;
              if (pcm.some((byte) => byte !== 0)) watch.arm();
              if (
                pendingPcmBytes + pcm.byteLength > MAX_PENDING_PCM_BYTES ||
                (speechAnalysis && speechAnalysis.speechPcm.byteLength !== pcm.byteLength)
              ) {
                const failure = new VoiceRefusal({
                  message:
                    speechAnalysis && speechAnalysis.speechPcm.byteLength !== pcm.byteLength
                      ? 'Local speech analysis must preserve the capture sample count.'
                      : 'Voice PCM upload queue exceeded its limit. The local recording is retained.',
                });
                this.#audioUploadError = failure;
                void runClient(this.#failActiveCapture(captureId, connectionId, generation, failure));
                return;
              }
              pendingPcmBytes += pcm.byteLength;
              const owned = new Uint8Array(pcm);
              const speechPcm = speechAnalysis === undefined ? owned : new Uint8Array(speechAnalysis.speechPcm);
              const classification =
                speechAnalysis === undefined
                  ? undefined
                  : {
                      echoReferenceActive: speechAnalysis.echoReferenceActive,
                      echoDiscriminated: speechAnalysis.echoDiscriminated,
                    };
              const upload = Effect.gen({ self: this }, function* () {
                if (this.#audioUploadError || generation !== this.captureGeneration || this.captureId !== captureId)
                  return;
                const windows = speechDetector ? yield* mediaIo(() => speechDetector.push(speechPcm)) : undefined;
                if (generation !== this.captureGeneration || this.captureId !== captureId || this.#audioUploadError)
                  return;
                const activity = yield* Effect.try({
                  try: () => activityLifecycle?.push(owned, windows, classification),
                  catch: voiceErrorFailure,
                });
                yield* mediaIo(() => this.transport.sendAudio(this.clientId, connectionId, captureId, owned, activity));
              }).pipe(
                Effect.catch((failure) => {
                  if (generation !== this.captureGeneration || this.captureId !== captureId) return Effect.void;
                  this.#audioUploadError = voiceFailureError(failure);
                  return this.#failActiveCapture(captureId, connectionId, generation, failure);
                }),
                // Debit only after consumption, including detector and transport time.
                Effect.ensuring(
                  Effect.sync(() => {
                    pendingPcmBytes -= owned.byteLength;
                  }),
                ),
              );
              if (!Queue.offerUnsafe(uploads, upload)) {
                pendingPcmBytes -= owned.byteLength;
                this.#audioUploadError = new VoiceRefusal({ message: 'Voice PCM upload queue is unavailable.' });
                this.failAttempt?.(this.#audioUploadError);
              }
            }, controller.signal)),
        ),
      );
      if (controller.signal.aborted || generation !== this.captureGeneration) return;
      if (Result.isFailure(acquired)) {
        const error = voiceFailureError(acquired.failure);
        yield* Effect.ignore(
          mediaIo(() =>
            this.transport.captureStopped(this.clientId, connectionId, captureId, error.name + ': ' + error.message),
          ),
        );
        this.captureId = undefined;
        this.captureGeneration += 1;
        this.#resolveCaptureEnd();
        return yield* Effect.fail(error);
      }
      const capture = acquired.success;
      if (
        generation !== this.captureGeneration ||
        this.captureId !== captureId ||
        this.abortController.signal.aborted
      ) {
        yield* mediaIo(() => capture.stop());
        return;
      }
      this.capture = capture;
      watch.arm();
      if (capture.completion)
        yield* Effect.forkScoped(
          mediaIo(() => capture.completion!).pipe(
            Effect.catch((error) => this.#failActiveCapture(captureId, connectionId, generation, error)),
          ),
          { startImmediately: true },
        );
      this.#resolveListening(true);
    });
  }

  #failActiveCapture(captureId: string, connectionId: string, generation: number, failure: Error) {
    return Effect.sync(() => {
      const error = voiceFailureError(failure);
      if (
        generation !== this.captureGeneration ||
        this.captureId !== captureId ||
        this.#captureController?.signal.aborted
      )
        return;
      if (!isConflict(error))
        void this.transport
          .captureStopped(this.clientId, connectionId, captureId, error.name + ': ' + error.message)
          .catch(() => undefined);
      this.failAttempt?.(error);
    });
  }

  // A cancelled permission prompt can still grant hardware. Join the original promise,
  // not the interruptible Effect waiting on it, and stop each handle exactly once.
  #stopCapture(): Promise<void> {
    this.#audioWatch?.clear();
    this.#captureController?.abort();
    this.capture = undefined;
    return (this.#captureStop ??= (async () => {
      const capture = await this.#captureGrant?.catch(() => undefined);
      await capture?.stop();
    })());
  }

  #finishCapture(captureId: string, connectionId: string, acknowledge: boolean) {
    return Effect.gen({ self: this }, function* () {
      const advertisedCapabilities = this.#advertisedCapabilities;
      yield* mediaIo(() => this.#stopCapture());
      if (!acknowledge) this.captureGeneration++;
      const drained = Deferred.makeUnsafe<void>();
      yield* Queue.offer(this.audioUploads!, Deferred.succeed(drained, undefined).pipe(Effect.asVoid));
      yield* Deferred.await(drained);
      if (this.speechDetector) yield* Effect.ignore(mediaIo(() => this.speechDetector!.reset()));
      this.speechDetector = undefined;
      this.activityLifecycle = undefined;
      if (!this.#daily) {
        yield* mediaIo(() => this.#device.releaseCapture?.() ?? this.#device.close());
        this.#captureController = undefined;
      }
      const currentCapabilities = this.#capabilities();
      if (
        advertisedCapabilities !== undefined &&
        !capabilitiesMatch(advertisedCapabilities, currentCapabilities) &&
        this.transport.refreshCapabilities
      ) {
        const refreshed = yield* Effect.result(
          mediaIo(() => this.transport.refreshCapabilities!(this.clientId, connectionId, currentCapabilities)),
        );
        if (Result.isFailure(refreshed) && isConflict(refreshed.failure)) return yield* Effect.fail(refreshed.failure);
        if (Result.isSuccess(refreshed) && this.activeConnectionId === connectionId)
          this.#advertisedCapabilities = currentCapabilities;
      }
      if (this.#audioUploadError) return yield* Effect.fail(this.#audioUploadError);
      this.captureId = undefined;
      this.captureGeneration += 1;
      this.#resolveListening(false);
      yield* (
        acknowledge ? mediaIo(() => this.transport.captureStopped(this.clientId, connectionId, captureId)) : Effect.void
      ).pipe(Effect.ensuring(Effect.sync(() => this.#resolveCaptureEnd())));
    });
  }

  #startPlayback(event: Extract<VoiceMediaClientEvent, { type: 'playback-start' }>, connectionId: string) {
    return Effect.gen({ self: this }, function* () {
      this.stopOutput('aborted');
      this.#scheduleActivityReset();
      const audioController = event.delivery === 'streamed' ? new AbortController() : undefined;
      const started = yield* Effect.result(
        Effect.try({
          try: () => {
            // Select once: a failed stream may already have played an audible prefix.
            if (
              audioController &&
              this.#device.capabilities.streamedPlayback &&
              this.#device.speakStream &&
              this.transport.receivePlaybackAudioStream
            ) {
              return this.#device.speakStream(
                event,
                this.transport.receivePlaybackAudioStream(
                  this.clientId,
                  connectionId,
                  event.playbackId,
                  audioController.signal,
                ),
              );
            }
            const audio = audioController
              ? this.transport.receivePlaybackAudio?.(
                  this.clientId,
                  connectionId,
                  event.playbackId,
                  audioController.signal,
                )
              : undefined;
            return this.#device.speak(event, audio);
          },
          catch: voiceErrorFailure,
        }),
      );
      if (Result.isFailure(started)) {
        audioController?.abort();
        yield* mediaIo(() =>
          this.transport.playbackFinished(
            this.clientId,
            connectionId,
            playbackFailure(event.playbackId, voiceFailureError(started.failure)),
          ),
        );
        this.#scheduleActivityReset();
        return;
      }
      const playback = started.success;
      this.#playback = playback;
      const output = {
        playbackId: event.playbackId,
        stop: (reason: 'stopped' | 'aborted') => {
          audioController?.abort();
          playback.stop(reason);
        },
      };
      this.output = output;
      yield* Effect.forkScoped(
        mediaIo(() => playback.completion).pipe(
          Effect.catch((error) => Effect.succeed(playbackFailure(event.playbackId, voiceFailureError(error)))),
          Effect.tap(() =>
            Effect.sync(() => {
              if (this.output === output) this.output = undefined;
              audioController?.abort();
            }),
          ),
          Effect.flatMap((result) =>
            mediaIo(() => this.transport.playbackFinished(this.clientId, connectionId, result)),
          ),
          Effect.catch((error) =>
            Effect.sync(() => {
              if (this.activeConnectionId === connectionId && !this.abortController.signal.aborted)
                this.failAttempt?.(error);
            }),
          ),
          Effect.onExit((exit) =>
            Effect.sync(() => {
              if (this.#playback !== playback || exit._tag === 'Failure') return;
              this.#playback = undefined;
              this.#scheduleActivityReset();
            }),
          ),
        ),
        { startImmediately: true },
      );
    });
  }

  #scheduleActivityReset(): void {
    const generation = this.captureGeneration;
    const lifecycle = this.activityLifecycle;
    const detector = this.speechDetector;
    if (!lifecycle || !detector) return;
    if (!this.audioUploads) return;
    const reset = Effect.gen({ self: this }, function* () {
      if (
        generation !== this.captureGeneration ||
        lifecycle !== this.activityLifecycle ||
        detector !== this.speechDetector
      )
        return;
      lifecycle.resetActivity();
      yield* Effect.ignore(mediaIo(() => detector.reset()));
    });
    if (!Queue.offerUnsafe(this.audioUploads, reset))
      this.failAttempt?.(new Error('Voice activity queue is unavailable.'));
  }

  #releaseMedia(closeDevice = true) {
    return Effect.gen({ self: this }, function* () {
      this.captureGeneration += 1;
      const speechDetector = this.speechDetector;
      this.speechDetector = undefined;
      this.activityLifecycle = undefined;
      this.#audioUploadError = undefined;
      this.#resolveListening(false);
      void speechDetector?.reset().catch(() => undefined);
      this.stopOutput('aborted');
      this.#playback = undefined;
      const daily = this.#daily;
      const connectionId = this.activeConnectionId;
      const stop = this.#stopCapture();
      const hadCapture = !!this.#captureController;
      this.#captureController = undefined;
      this.#daily = undefined;
      const release = (this.#dailyRelease ??= (async () => {
        let failed = false;
        try {
          await stop;
        } catch {
          failed = true;
        }
        try {
          if (closeDevice || (hadCapture && !this.#device.releaseCapture)) await this.#device.close();
          else if (hadCapture) await this.#device.releaseCapture?.();
        } catch {
          failed = true;
        }
        if (daily && connectionId) {
          const { acquisitionToken, retirementGeneration } = daily;
          const send = () =>
            this.transport.deviceReleased!(this.clientId, connectionId, {
              acquisitionToken,
              retirementGeneration,
              hardwareReleased: !failed,
              ...(failed ? { teardownError: 'Microphone shutdown failed.' } : {}),
            });
          if (!failed) await this.#confirm(daily, connectionId, send);
          else await send().catch(() => undefined);
        }
        if (failed) throw new VoiceRefusal({ message: 'Microphone shutdown failed.' });
      })());
      yield* mediaIo(async () => {
        const results = await Promise.allSettled([release, this.#liveRelease]);
        for (const result of results) if (result.status === 'rejected') throw result.reason;
      });
      this.#dailyRelease = undefined;
      this.captureId = undefined;
      this.#resolveCaptureEnd();
    });
  }

  #resolveListening(listening: boolean): void {
    Deferred.doneUnsafe(this.listeningChanged, Effect.succeed(listening));
    this.listeningChanged = Deferred.makeUnsafe();
  }

  #resolveCaptureEnd(): void {
    Deferred.doneUnsafe(this.captureEnded, Effect.void);
    this.captureEnded = Deferred.makeUnsafe();
  }

  #nextConnectionId(): string {
    const suffix = `:${(++this.connectionAttempt).toString(36)}`;
    return `${this.connectionId.slice(0, MAX_CONNECTION_ID_LENGTH - suffix.length)}${suffix}`;
  }
}
