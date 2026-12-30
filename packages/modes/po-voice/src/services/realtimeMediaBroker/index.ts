import type { PoHubMediaRegistration } from '@agimon-ai/po-core/hubChannel';
import { Context, Deferred, Effect } from 'effect';

import {
  rethrowVoiceCause,
  type VoiceBoundaryFailure,
  voiceBoundaryFailure,
} from '../../dataTypes/voiceBoundaryFailure';
import type { IClock, TimerHandle } from '../../types';
import { REALTIME_LIMITS } from '../../types/realtime';
import type {
  RealtimeBrowserState,
  RealtimeControl,
  RealtimeEvent,
  RealtimeHostSnapshot,
  RealtimeLoopback,
  RealtimeMediaCommand,
  RealtimeProvider,
  ScreenPlanner,
} from '../../types/realtime';
import { RealtimeSession, type RealtimeSessionIdentity } from '../realtimeSession';

type Command = RealtimeMediaCommand extends infer Event
  ? Event extends RealtimeMediaCommand
    ? Omit<Event, 'sequence'>
    : never
  : never;

export type RealtimeMediaBrokerDiagnostic = Readonly<{
  code: 'cleanup_failed';
  owner: 'realtimeMediaBroker';
  stage: 'handoff_cleanup';
}>;

type LoopbackResolver = NonNullable<RealtimeProvider['localLoopback']>;
const resolveLocalCall = Symbol('verified Desktop voice call');
type LocalBinding = Parameters<LoopbackResolver>[0] & { [resolveLocalCall]?(): RealtimeLoopback | undefined };

/** Pass as hybrid.localLoopback at host runtime construction. A copied binding has no authority. */
export const verifiedLocalLoopback: LoopbackResolver = (binding: LocalBinding) => binding[resolveLocalCall]?.();

export interface RealtimeMediaBrokerOptions {
  desktopSource?(): { registration?: PoHubMediaRegistration; sessionId?: string | null };
  identity: RealtimeSessionIdentity;
  instructions: string;
  provider: RealtimeProvider;
  clock: IClock;
  ownsMedia(this: void): boolean;
  supportsOutputSuppression?(): boolean;
  publish(command: Command): void;
  acquire?(
    session: RealtimeSession,
    workSessionId?: string,
  ): { acquisitionToken?: string; retirementGeneration?: number };
  retiring?(): void;
  purge?(callGenerationId: string, retired: boolean, suppressing?: boolean): void;
  onDiagnostic?(diagnostic: RealtimeMediaBrokerDiagnostic): void;
}

/** A single host-authorized activation beneath the existing media lease. */
export class RealtimeMediaBroker {
  private desktop?: { abort(): void; current(): boolean };
  private proposal: ((event: Extract<RealtimeEvent, { type: 'live-proposal' }>) => void) | undefined;
  private generation: string = crypto.randomUUID();
  private session: RealtimeSession;
  private readonly events: RealtimeHostSnapshot['events'] = [];
  private sequence = 0;
  private inboundFloor = 0;
  private readonly retiringSessions = new Set<RealtimeSession>();
  private muted = false;
  private suppressed = false;
  private reconnecting = false;
  private releasingRoute = false;
  /** A replacement call follows the current stop. */
  private moving = false;
  private readonly pendingSends = new Set<(error?: Error) => void>();
  private readonly listeners = new Set<() => void>();
  private pendingBytes = 0;
  private deliveryRevision = 0;
  private browser: RealtimeBrowserState | undefined;
  private lastHostPoll: number;
  private watchdog: TimerHandle | undefined;
  private watchdogGeneration = 0;

  private static readonly WATCHDOG_INTERVAL_MS = 1_000;
  public constructor(private readonly options: RealtimeMediaBrokerOptions) {
    this.lastHostPoll = options.clock.now();
    this.session = this.createSession();
    const generation = ++this.watchdogGeneration;
    this.watchdog = options.clock.setInterval(() => {
      if (generation !== this.watchdogGeneration) return;
      this.check();
    }, RealtimeMediaBroker.WATCHDOG_INTERVAL_MS);
  }

  public get binding() {
    return {
      callGenerationId: this.generation,
      protocol: this.options.provider.protocol ?? 'quicksilver',
      controlTransport: this.options.provider.controlTransport ?? 'client-relay',
    };
  }

  private publish(command: Command): void {
    this.options.publish({ ...command, ...this.binding });
  }

  private createSession(): RealtimeSession {
    const generation = this.generation;
    return new RealtimeSession({
      identity: this.options.identity,
      provider: this.options.provider,
      clock: this.options.clock,
      ownsMedia: () => this.options.ownsMedia() && this.options.clock.now() - this.lastHostPoll <= 10_000,
      onEvent: (event) => {
        if (generation !== this.generation || !this.active) return;
        if (event.type === 'live-proposal') {
          if (this.binding.controlTransport === 'host-sideband') this.proposal?.(event);
          return;
        }
        this.record({ ...event, origin: 'host-sideband' });
        this.settlePendingSends();
      },
      stopMedia: () => {
        if (generation !== this.generation) return;
        this.purge(true);
        this.options.retiring?.();
        this.publish({
          type: 'realtime-stop',
          activationId: this.activationId,
          ...(this.moving ? { moving: true, muted: this.muted } : {}),
        });
      },
    });
  }

  public handoffRoute(instructions: string): void {
    this.check();
    if (!this.active) throw new Error('Live media is no longer active.');
    this.events.length = 0;
    this.inboundFloor = this.sequence;
    this.options.instructions = instructions;
    this.moving = true;
    try {
      this.handoff(this.options.identity, this.options.ownsMedia);
    } finally {
      this.moving = false;
    }
  }

  /** Keep the activation cursor while waiting for the old acquisition, never the old peer. */
  public async handoffReleasedRoute(
    instructions: string,
    workSessionId: string | undefined,
    release: () => Promise<void>,
  ): Promise<void> {
    this.check();
    if (!this.active || this.releasingRoute) throw new Error('Live media is no longer active.');
    this.releasingRoute = true;
    this.moving = true;
    this.reconnecting = true;
    this.events.length = 0;
    this.inboundFloor = this.sequence;
    this.desktop?.abort();
    this.proposal = undefined;
    try {
      await this.session.closeAsync();
      await release();
      if (!this.releasingRoute || !this.options.ownsMedia()) throw new Error('Live media changed.');
      this.options.instructions = instructions;
      this.generation = crypto.randomUUID();
      this.browser = undefined;
      this.lastHostPoll = this.options.clock.now();
      this.session = this.createSession();
      this.releasingRoute = false;
      this.start(workSessionId);
      this.moving = false;
    } catch (error) {
      this.close();
      throw error;
    }
  }

  /** Replace physical media, retaining the host activation and its event cursor. */
  public handoff(identity: RealtimeSessionIdentity, ownsMedia: () => boolean): void {
    if (!this.active || identity.activationId !== this.activationId)
      throw new Error('Live media handoff requires the current activation.');
    this.desktop?.abort();
    this.proposal = undefined;
    this.events.length = 0;
    this.inboundFloor = this.sequence;
    if (this.options.provider.terminateCall) {
      this.retiringSessions.add(this.session);
      void this.awaitHandoff().catch(() => {
        // Only a successful close removes the session from the acquisition and shutdown barrier.
        this.reportDiagnostic({
          code: 'cleanup_failed',
          owner: 'realtimeMediaBroker',
          stage: 'handoff_cleanup',
        });
      });
    } else this.session.close();
    this.generation = crypto.randomUUID();
    this.options.identity = identity;
    this.options.ownsMedia = ownsMedia;
    this.browser = undefined;
    this.lastHostPoll = this.options.clock.now();
    this.session = this.createSession();
    this.reconnecting = true;
    this.start();
  }

  public get outputSuppressed(): boolean {
    return this.suppressed;
  }

  public get activationId(): string {
    return this.options.identity.activationId;
  }
  public get active(): boolean {
    return this.releasingRoute || (this.session.state !== 'failed' && this.session.state !== 'closed');
  }

  public start(workSessionId?: string): void {
    const { provider, identity } = this.options;
    const exactReadbackCorrelation =
      identity.hubConnectionId &&
      provider.exactReadbackCorrelation === true &&
      provider.protocol === 'quicksilver' &&
      provider.controlTransport === 'client-relay';
    this.publish({
      type: 'realtime-start',
      ...this.options.acquire?.(this.session, workSessionId),
      activationId: this.activationId,
      muted: this.muted,
      ...(this.suppressed ? { outputSuppressed: true } : {}),
      ...(exactReadbackCorrelation ? { exactReadbackCorrelation: true } : {}),
    });
  }

  public check(): void {
    if (!this.active) {
      this.clearWatchdog();
      this.settlePendingSends();
      return;
    }
    this.session.checkOwnership();
    this.desktop?.current();
    if (!this.active) this.clearWatchdog();
    this.settlePendingSends();
  }

  public async negotiate(sdp: string): Promise<string> {
    try {
      const session = this.session;
      if (this.retiringSessions.size) await this.awaitHandoff();
      if (session !== this.session) throw new Error('Live media generation ended.');
      const call = await session.negotiate(this.options.identity, {
        sdp,
        instructions: this.options.instructions,
      });
      return call.sdp;
    } finally {
      if (!this.active) this.clearWatchdog();
      this.settlePendingSends();
    }
  }

  // Only the ordinary audio companion uses relay. These messages never establish
  // host provenance and must not authorize Live Desktop proposals or vision.
  private acceptsRelay(raw: string): boolean {
    if (this.binding.controlTransport !== 'client-relay' || this.binding.protocol !== 'quicksilver') return false;
    try {
      const value: unknown = JSON.parse(raw);
      return (
        typeof value === 'object' &&
        value !== null &&
        'type' in value &&
        typeof value.type === 'string' &&
        [
          'session.started',
          'session.updated',
          'input_transcript.added',
          'output_transcript.added',
          'turn.done',
          'approval_readback.completed',
          'delegation.created',
          'error',
        ].includes(value.type)
      );
    } catch {
      return false;
    }
  }

  public receive(raw: string, hubConnectionId?: string): boolean {
    if (hubConnectionId !== this.options.identity.hubConnectionId || !this.acceptsRelay(raw)) return false;
    const event = this.session.receive(this.options.identity, raw);
    if (!this.active) this.clearWatchdog();
    this.settlePendingSends();
    if (event) this.record({ ...event, origin: 'client-relay' });
    return true;
  }

  private record(event: RealtimeEvent): void {
    this.events.push({ sequence: ++this.sequence, event });
    if (this.events.length > 64) this.events.shift();
    const listeners = [...this.listeners];
    this.listeners.clear();
    for (const listener of listeners) listener();
  }

  /** The words of a call must not wait for the next poll. */
  public onEvent(cursor: number, listener: () => void): () => void {
    if (this.sequence > cursor && this.events.length > 0) {
      listener();
      return () => undefined;
    }
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  public updateBrowser(state: RealtimeBrowserState): void {
    this.check();
    // Terminal browser reports acknowledge physical local cleanup even after host closure.
    if (this.releasingRoute) return;
    if (!this.active && state.connection !== 'closed' && state.connection !== 'failed') return;
    if (state.connection !== 'connected') this.session.cancelReadback();
    this.browser = { ...state };
    this.muted = state.muted;
    if (state.connection === 'failed') this.session.mediaFailed(this.options.identity);
    else if (state.connection === 'closed') this.close();
    else if (state.connection === 'connected') this.session.mediaConnected(this.options.identity);
    if (!this.active) this.clearWatchdog();
    this.settlePendingSends();
  }

  public poll(after: number): RealtimeHostSnapshot {
    this.check();
    after = Math.max(after, this.inboundFloor);
    if (after > this.sequence || (this.events.length > 0 && after < this.events[0]!.sequence - 1)) {
      this.close();
      throw new Error('Live voice event gap. Start a fresh activation.');
    }
    this.lastHostPoll = this.options.clock.now();
    const state = this.session.state;
    return {
      activationId: this.activationId,
      ...this.binding,
      state: this.releasingRoute || state === 'idle' || state === 'negotiating' ? 'connecting' : state,
      cursor: this.sequence,
      events: this.events.filter((entry) => entry.sequence > after),
      ...(this.browser === undefined ? {} : { browser: { ...this.browser } }),
    };
  }

  public send(messages: string[], signal?: AbortSignal): void | Promise<void> {
    this.check();
    signal?.throwIfAborted();
    // Do not enqueue an approval for a future connection or downgrade it to an announcement.
    if (!this.session.beginReadback(messages, this.suppressed)) throw new Error('Live approval readback unavailable.');
    if (this.suppressed) return;
    if (this.reconnecting && this.active) {
      const bytes = new TextEncoder().encode(JSON.stringify(messages)).byteLength;
      if (
        this.pendingSends.size >= REALTIME_LIMITS.retainedRequests ||
        bytes > REALTIME_LIMITS.eventBytes ||
        this.pendingBytes + bytes > REALTIME_LIMITS.retainedRequests * REALTIME_LIMITS.eventBytes
      )
        throw new Error('Live voice pending send budget was exhausted.');
      const revision = this.deliveryRevision;
      const pendingMessages = [...messages];
      this.pendingBytes += bytes;
      let settled = false;
      const completion = Deferred.makeUnsafe<void, VoiceBoundaryFailure>();
      const finish = (error?: Error): void => {
        if (settled) return;
        settled = true;
        this.pendingSends.delete(finish);
        this.pendingBytes -= bytes;
        signal?.removeEventListener('abort', abort);
        if (error) Deferred.doneUnsafe(completion, Effect.fail(voiceBoundaryFailure(error)));
        else {
          try {
            // Publish synchronously in insertion order. A new handoff may start reentrantly.
            if (this.deliveryRevision !== revision) throw new Error('Live voice ended before delivery.');
            const sent = this.send(pendingMessages, signal);
            Deferred.doneUnsafe(
              completion,
              sent ? Effect.tryPromise({ try: () => sent, catch: voiceBoundaryFailure }) : Effect.void,
            );
          } catch (failure) {
            Deferred.doneUnsafe(completion, Effect.fail(voiceBoundaryFailure(failure)));
          }
        }
      };
      const abort = (): void => finish(new Error('Live voice send aborted.'));
      this.pendingSends.add(finish);
      signal?.addEventListener('abort', abort, { once: true });
      return Effect.runPromiseWith(Context.empty())(Deferred.await(completion)).catch(rethrowVoiceCause);
    }
    if (this.session.state !== 'active') throw new Error('Live voice is not connected.');
    if (this.binding.controlTransport === 'host-sideband') return this.session.send(messages);
    try {
      this.publish({ type: 'realtime-send', activationId: this.activationId, messages });
    } catch (error) {
      this.session.cancelReadback();
      throw error;
    }
  }

  private settlePendingSends(): void {
    if (this.session.state === 'active') this.reconnecting = false;
    else if (this.active) return;
    const error = this.active ? undefined : new Error('Live voice ended before delivery.');
    const pending = [...this.pendingSends];
    this.pendingSends.clear();
    for (const finish of pending) finish(error);
  }

  public control(action: RealtimeControl): void {
    this.check();
    if (!this.active) throw new Error('Live voice is not active.');
    if (action === 'mute' || action === 'unmute') this.muted = action === 'mute';
    if (action === 'silenceOutput' || action === 'unsilenceOutput') {
      if (this.options.supportsOutputSuppression?.() !== true)
        throw new Error('Live media client does not support output suppression.');
      this.suppressed = action === 'silenceOutput';
      if (this.suppressed) {
        // Discard delayed sends without failing the activation or revoking Desktop.
        this.options.purge?.(this.generation, false, true);
        for (const finish of this.pendingSends) finish();
      }
    }
    if (action === 'interrupt' || action === 'silenceOutput') this.session.interrupt();
    this.publish({ type: 'realtime-control', activationId: this.activationId, action });
  }

  /** Invalidation only. The status read separately authenticates the requesting client. */
  public approvalChanged(): void {
    if (this.active && this.options.ownsMedia())
      this.publish({ type: 'approval-changed', activationId: this.activationId });
  }

  public openSession(sessionId: string): void {
    this.check();
    if (!this.active) throw new Error('Live voice is not active.');
    this.publish({ type: 'open-session', activationId: this.activationId, sessionId });
  }

  private purge(retired: boolean): void {
    // Text can contain a visual summary. Never replay a pre-boundary delivery.
    this.desktop?.abort();
    this.deliveryRevision++;
    this.options.purge?.(this.generation, retired);
    for (const finish of this.pendingSends) finish(new Error('Live voice ended before delivery.'));
  }

  public desktopChannel(onProposal: NonNullable<RealtimeMediaBroker['proposal']>) {
    const { provider, identity } = this.options;
    if (!provider.desktop || this.session.state !== 'active') return;
    const current = this.session;
    const context = { ...provider.desktop, mediaLeaseId: identity.mediaLeaseId, connectionId: identity.connectionId };
    if (this.binding.controlTransport === 'client-relay') {
      // Relay events and client metadata are never proof. Require a separate host capability.
      if (
        provider.desktop.provider !== 'codex-hybrid' ||
        provider.protocol !== 'quicksilver' ||
        !provider.describeFrame
      )
        return;
      let resolve: (() => RealtimeLoopback | undefined) | undefined;
      const binding = Object.freeze({
        ...identity,
        callGenerationId: this.generation,
        [resolveLocalCall](): RealtimeLoopback | undefined {
          return this === binding ? resolve?.() : undefined;
        },
      });
      this.desktop?.abort();
      const lifetime = new AbortController();
      const revision = this.deliveryRevision;
      const sameCall = () =>
        this.session === current &&
        current.state === 'active' &&
        binding.callGenerationId === this.generation &&
        identity.mediaLeaseId === binding.mediaLeaseId &&
        identity.connectionId === binding.connectionId &&
        identity.activationId === binding.activationId &&
        identity.hubConnectionId === binding.hubConnectionId &&
        this.options.ownsMedia();
      const valid = () => !lifetime.signal.aborted && revision === this.deliveryRevision && sameCall();
      const source = this.options.desktopSource?.();
      const registration = source?.registration;
      const target = source?.sessionId;
      let callProof: AbortSignal | undefined;
      if (
        registration &&
        target &&
        binding.hubConnectionId &&
        registration.hubConnectionId === binding.hubConnectionId &&
        registration.mediaConnectionId === binding.connectionId &&
        valid()
      ) {
        const proof = registration.desktopVoiceSignal?.(target);
        if (proof && !proof.aborted) {
          callProof = proof;
          const signal = AbortSignal.any([proof, lifetime.signal]);
          const capability: RealtimeLoopback = {
            signal,
            send: (messages) => {
              if (verifiedLocalLoopback(binding) !== capability || this.reconnecting)
                throw new Error('Live loopback unavailable.');
              void this.send(messages, signal);
            },
          };
          resolve = () => {
            const live = this.options.desktopSource?.();
            if (
              !signal.aborted &&
              valid() &&
              live?.registration === registration &&
              live.sessionId === target &&
              registration.desktopVoiceSignal?.(target) === proof
            )
              return capability;
            lifetime.abort();
            return undefined;
          };
        }
      }
      const loopback = provider.localLoopback?.(binding);
      if (!loopback || loopback.signal.aborted) {
        lifetime.abort();
        return;
      }
      const signal = AbortSignal.any([loopback.signal, lifetime.signal]);
      const trusted = () => {
        if (
          !signal.aborted &&
          valid() &&
          this.proposal === onProposal &&
          provider.localLoopback?.(binding) === loopback
        )
          return true;
        lifetime.abort();
        return false;
      };
      this.proposal = onProposal;
      const desktop = { abort: () => lifetime.abort(), current: trusted };
      this.desktop = desktop;
      const plan = provider.planScreen;
      const planScreen: ScreenPlanner | undefined =
        plan &&
        (async (input) => {
          if (!trusted()) throw new Error('Live loopback unavailable.');
          const combined = AbortSignal.any([signal, input.signal, input.grant.signal]);
          combined.throwIfAborted();
          const result = await plan({ ...input, signal: combined, current: trusted });
          combined.throwIfAborted();
          if (!trusted()) throw new Error('Live loopback unavailable.');
          return result;
        });
      return {
        context,
        current: trusted,
        // Sealing drops Desktop authority, not the original voice call. Never queue for a replacement.
        sameVoiceCall: () => {
          const live = this.options.desktopSource?.();
          return (
            !this.reconnecting &&
            sameCall() &&
            this.desktop === desktop &&
            live?.registration === registration &&
            live?.sessionId === target &&
            (callProof
              ? !callProof.aborted && !!target && registration?.desktopVoiceSignal?.(target) === callProof
              : !loopback.signal.aborted && provider.localLoopback?.(binding) === loopback)
          );
        },
        signal,
        planScreen,
        sendImage: (bytes: Uint8Array) => current.describeImage(bytes, loopback, trusted),
        detach: () => {
          lifetime.abort();
          if (this.desktop === desktop) {
            this.desktop = undefined;
            this.proposal = undefined;
            current.seal();
          }
        },
      };
    }
    if (!provider.terminateCall) return;
    this.proposal = onProposal;
    return {
      context,
      sendImage: (bytes: Uint8Array) => Promise.resolve(current.sendImage(bytes)),
      detach: () => {
        if (this.proposal === onProposal) this.proposal = undefined;
      },
    };
  }

  public async awaitHandoff(): Promise<void> {
    await Promise.all(
      [...this.retiringSessions].map(async (session) => {
        await session.closeAsync();
        this.retiringSessions.delete(session);
      }),
    );
  }

  public seal(): void {
    this.desktop?.abort();
    this.proposal = undefined;
    this.events.length = 0;
    this.inboundFloor = this.sequence;
    this.purge(false);
    this.session.seal();
  }

  public async closeAsync(): Promise<void> {
    const session = this.session;
    this.close();
    await Promise.all([this.awaitHandoff(), session.closeAsync()]);
  }

  public close(): void {
    this.releasingRoute = false;
    const abandoned = this.moving;
    this.moving = false;
    this.clearWatchdog();
    this.session.close();
    // The page kept its client for a replacement call that will not come.
    if (abandoned) this.publish({ type: 'realtime-stop', activationId: this.activationId });
    this.settlePendingSends();
    this.events.length = 0;
    // Do not invent a browser playback/capture outcome before its terminal report.
  }

  private reportDiagnostic(diagnostic: RealtimeMediaBrokerDiagnostic): void {
    const onDiagnostic = this.options.onDiagnostic?.bind(this.options);
    if (!onDiagnostic) return;
    try {
      const result: unknown = onDiagnostic(diagnostic);
      if (result instanceof Promise) void result.catch(() => undefined);
    } catch {
      // Diagnostic failure must never release the acquisition or shutdown barrier.
    }
  }

  private clearWatchdog(): void {
    this.watchdogGeneration += 1;
    if (this.watchdog !== undefined) this.options.clock.clear(this.watchdog);
    this.watchdog = undefined;
  }
}
