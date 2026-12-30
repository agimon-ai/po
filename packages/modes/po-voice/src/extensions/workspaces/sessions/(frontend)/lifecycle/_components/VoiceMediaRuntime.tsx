import { poClientMetadataFrom } from '@agimon-ai/po-core/clientMetadata';
import { BrowserRealtimeSession, type BeforeComposerSubmit, type WebPluginRuntime } from '@agimon-ai/po-core/web';
import { clientMetadata } from '@agimon-ai/po-web-security/browser';

import { voice } from '../../../../../../../generated/client';
import {
  VoiceMediaClient,
  type RealtimeBrowserSessionFactory,
  type VoiceMediaClientConnectionState,
} from '../../../../../../dataTypes/voiceMediaClient';
import type { VoiceMediaDevice } from '../../../../../../types/clientMedia';
import type { RealtimeBrowserState } from '../../../../../../types/realtime';
import { acquireBrowserMic } from '../../_lib/browserMicArbiter';
import { bindVoiceDictation } from '../../_lib/voiceDictation';
import { warnVoiceFrontend } from '../../_lib/voiceLogger';
import {
  activeVoiceSession,
  applyRealtimeCaptionEvent,
  applyRealtimeDelegationMessage,
  bindVoiceMediaWeb,
  clearVoiceLiveCaption,
  replySession,
  setVoiceLiveCaption,
  voiceArmedApproval,
  voiceLiveCaption,
  voiceMediaBrowserState,
  voiceMediaHandoff,
  voiceMediaPageRuntime,
  voiceRealtimeBrowserControls,
} from '../../_lib/voiceMediaWakeStore';
import { closeVoiceMicrophoneQuestion, voiceMicrophoneConstraints } from '../../_lib/voiceMicrophoneStore';
import { BrowserVoiceMediaDevice } from '../_lib/browserMediaDevice';
import { browserVoiceMediaClientId } from '../_lib/browserMediaIdentity';
import { BrowserVoiceMediaTransport } from '../_lib/clientMediaTransport';

function reportVoiceRuntimeFailure(action: string, error: unknown): void {
  warnVoiceFrontend(`${action}:`, error instanceof Error ? error.name : typeof error);
}

// Each reconnect rotates both the command sender and the ephemeral dictation recipient.
function webLease(sessionId: string | null, claim: boolean, takeover?: number) {
  let actions: ReturnType<typeof bindVoiceMediaWeb> | undefined;
  let unbind: (() => void) | undefined;
  let relay: Parameters<ReturnType<typeof bindVoiceMediaWeb>['relay']>[0];
  function dispose() {
    unbind?.();
    unbind = undefined;
    actions?.dispose();
    actions = undefined;
  }
  const transport = new BrowserVoiceMediaTransport(sessionId, claim, takeover, (binding) => {
    relay = binding;
    if (!binding) dispose();
    else actions?.relay(binding);
  });
  const realtime: RealtimeBrowserSessionFactory = (options) => {
    const current = actions;
    current?.outputSuppressed(options.outputSuppressed === true);
    const peer = new BrowserRealtimeSession(
      {
        ...options,
        onAutoplayBlocked(blocked: boolean) {
          if (options.signal?.aborted) return;
          current?.autoplayBlocked(blocked ? () => peer.resumeAudio() : undefined);
        },
        onOutputSuppressed(value: boolean) {
          if (!options.signal?.aborted) current?.outputSuppressed(value);
        },
      },
      voiceMicrophoneConstraints,
      undefined,
      undefined,
      (signal?: AbortSignal) => acquireBrowserMic('live', signal),
    );
    options.signal?.addEventListener('abort', () => current?.autoplayBlocked(), { once: true });
    return peer;
  };
  return {
    transport,
    realtime,
    dispose,
    autoplayBlocked(retry: () => Promise<void>) {
      actions?.autoplayBlocked(retry);
    },
    connection(client: VoiceMediaClient, phase: VoiceMediaClientConnectionState) {
      dispose();
      if (phase !== 'connected') return;
      actions = bindVoiceMediaWeb(sessionId, client, transport.control);
      if (relay) actions.relay(relay);
      const generation = client.registrationGeneration;
      if (sessionId && generation !== undefined)
        unbind = bindVoiceDictation(sessionId, generation, (ack) => transport.dictationAck(ack));
    },
  };
}

class PageVoiceMediaRuntime {
  private sessionLease?: ReturnType<typeof webLease>;
  private globalLease?: ReturnType<typeof webLease>;
  private readonly device = new BrowserVoiceMediaDevice(true, voiceMicrophoneConstraints, (retry) =>
    this.sessionLease?.autoplayBlocked(retry),
  );
  private readonly clientId = browserVoiceMediaClientId();
  private ownedSessionId: string | null = null;
  private handoffActive = false;
  private releaseAudioPending = false;
  private selectionGeneration = 0;
  private client: VoiceMediaClient | undefined;
  private globalClient: VoiceMediaClient | undefined;
  private replySessionId: string | undefined;
  private boundSessionId: string | undefined;
  private operation: Promise<void> = Promise.resolve();
  private readonly unsubscribe: () => void;
  private readonly closeOnPageHide = (): void => this.close();
  private closed = false;
  /** The host's session navigation, from the latest mounted plugin runtime. */
  public openSession: ((sessionId: string) => void) | undefined;

  public constructor() {
    // Ownership arrives after the command round trip. Arm now so the tap that
    // requested voice can unlock Web Audio on mobile Safari before that reply.
    this.device.armUserGesture();
    const selection = (): void => this.select(activeVoiceSession.store.state);
    const ownership = activeVoiceSession.store.subscribe(selection);
    const handoff = voiceMediaHandoff.store.subscribe(selection);
    this.unsubscribe = () => {
      ownership.unsubscribe();
      handoff.unsubscribe();
    };
    window.addEventListener('pagehide', this.closeOnPageHide, { once: true });
    this.select(activeVoiceSession.store.state);
  }

  public invoke?: WebPluginRuntime['invokeServerMethod'];
  public binding: WebPluginRuntime['composerSubmitBinding'];
  private focusedSessionId?: string;

  public captureSubmission(input: Parameters<BeforeComposerSubmit>[0]): (() => void) | undefined {
    const generation = this.selectionGeneration;
    const sessionId = input.sessionId;
    const binding = this.binding?.(sessionId);
    if (this.closed || voiceMediaHandoff.store.state || !binding || binding.actorId !== input.actorId) return;
    // Selection changes synchronously, while detaching the previous client can wait on I/O.
    if (activeVoiceSession.store.state !== sessionId && this.replySessionId !== sessionId) return;
    const client =
      voiceMediaBrowserState.store.state?.sessionId === null
        ? this.globalClient
        : this.boundSessionId === sessionId
          ? this.client
          : undefined;
    const stop = client?.capturePlayback(binding, input);
    if (!stop) return;
    return () => {
      if (
        !this.closed &&
        generation === this.selectionGeneration &&
        this.binding?.(sessionId) === binding &&
        (client === this.client || client === this.globalClient)
      )
        stop();
    };
  }

  public focus(sessionId: string): void {
    this.focusedSessionId = sessionId;
    if (this.replySessionId && this.replySessionId !== sessionId) this.releaseReplies(this.replySessionId);
  }

  public releaseReplies(sessionId: string): void {
    if (this.replySessionId !== sessionId) return;
    this.replySessionId = undefined;
    replySession.reset();
    this.selectionGeneration++;
    this.operation = this.detach().catch((error: unknown) => {
      reportVoiceRuntimeFailure('Voice spoken replies detach failed', error);
    });
  }

  /** A speaker tap never prepares the microphone, speech detector or realtime peer. */
  public async prepareReplies(sessionId: string): Promise<void> {
    if (this.closed || activeVoiceSession.store.state || voiceMediaHandoff.store.state)
      throw new Error('Stop active Voice before enabling spoken replies.');
    this.replySessionId = sessionId;
    const generation = ++this.selectionGeneration;
    await this.operation;
    if (this.closed || generation !== this.selectionGeneration) throw new Error('Voice session changed.');
    await this.attach(sessionId, generation, true, undefined, true);
    const client = this.client;
    if (!client || this.replySessionId !== sessionId) throw new Error('Voice session changed.');
    await client.waitForConnection();
    if (this.client !== client || this.replySessionId !== sessionId) throw new Error('Voice session changed.');
    replySession.update(() => sessionId);
  }

  public close(): void {
    if (this.closed) return;
    this.closed = true;
    voiceArmedApproval.clear();
    clearVoiceLiveCaption();
    if (this.replySessionId) replySession.reset();
    // An open device question would otherwise outlive the capture that asked it.
    closeVoiceMicrophoneQuestion();
    window.removeEventListener('pagehide', this.closeOnPageHide);
    this.unsubscribe();
    this.sessionLease?.dispose();
    this.globalLease?.dispose();
    this.client?.endRealtime();
    this.globalClient?.endRealtime();
    const dispose = async (): Promise<void> => {
      try {
        const settled = await Promise.allSettled([this.detach(), this.globalClient?.stop(false)]);
        for (const result of settled) {
          if (result.status === 'rejected') reportVoiceRuntimeFailure('Voice runtime cleanup failed', result.reason);
        }
        this.globalClient = undefined;
      } finally {
        await this.device.close();
      }
    };
    this.operation = this.operation.then(dispose, dispose).then(
      () => undefined,
      (error: unknown) => {
        reportVoiceRuntimeFailure('Voice runtime disposal failed', error);
      },
    );
  }

  /** Global browser lease and WebRTC peer outlive every agent route and session focus change. */
  public async prepareLiveActivation(takeoverGeneration?: number): Promise<{ clientId: string; connectionId: string }> {
    if (this.closed) throw new Error('Voice media page is closed.');
    if (this.replySessionId) this.releaseReplies(this.replySessionId);
    // A takeover reconnects with the generation it displaces; the old lease cannot carry it.
    if (takeoverGeneration !== undefined && this.globalClient) {
      voiceArmedApproval.clear();
      clearVoiceLiveCaption();
      const old = this.globalClient;
      this.globalLease?.dispose();
      this.globalClient = undefined;
      await old.stop(false);
    }
    // Only an explicit person action creates this one-shot idle-lease claim.
    if (!this.globalClient) this.startGlobalClient(true, takeoverGeneration);
    if (!this.globalClient) throw new Error('Global Voice media is unavailable.');
    return (this.globalClient as VoiceMediaClient).waitForConnection();
  }

  public async prepareSessionActivation(
    sessionId: string,
    takeoverGeneration?: number,
  ): Promise<{ clientId: string; connectionId: string }> {
    if (this.closed) throw new Error('Voice media page is closed.');
    if (this.replySessionId) this.releaseReplies(this.replySessionId);
    await this.operation;
    if (takeoverGeneration !== undefined || voiceMediaBrowserState.store.state?.phase === 'conflict')
      await this.detach();
    await this.attach(sessionId, this.selectionGeneration, true, takeoverGeneration);
    if (!this.client) throw new Error('Session Voice media is unavailable.');
    return this.client.waitForConnection();
  }

  private startGlobalClient(claimForActivation = false, takeoverGeneration?: number): void {
    try {
      if (this.closed) return;
      // The media client's connect loop retries startup failures. A one-shot status probe must not block it.
      const device: VoiceMediaDevice = {
        capabilities: {
          capture: false,
          playback: false,
          captureActivity: false,
          autonomousOrchestration: false,
          realtime: true,
        },
        async startCapture() {
          throw new Error('Global live Voice does not accept PCM capture.');
        },
        speak() {
          throw new Error('Global live Voice does not accept PCM playback.');
        },
        async close() {},
      };
      const lease = webLease(null, claimForActivation, takeoverGeneration);
      let client!: VoiceMediaClient;
      const onConnection = (phase: VoiceMediaClientConnectionState, error?: unknown): void => {
        if (this.globalClient !== client) return;
        if (this.closed) return;
        lease.connection(client, phase);
        if (phase !== 'connected') voiceArmedApproval.clear();
        if (phase === 'conflict') this.reportOwnership(null, error, takeoverGeneration);
        const current = voiceMediaBrowserState.store.state;
        if (current?.sessionId !== null) return;
        if (phase === 'disconnected' && current.realtime?.connection !== 'failed') {
          clearVoiceLiveCaption();
          voiceMediaBrowserState.reset();
          return;
        }
        if (phase !== 'disconnected') voiceMediaBrowserState.update(() => ({ ...current, phase }));
      };
      const onRealtime = (realtime: RealtimeBrowserState | undefined, interrupted?: boolean): void => {
        if (this.globalClient !== client) return;
        if (realtime?.connection !== 'connected') {
          voiceArmedApproval.clear();
          if (realtime === undefined || realtime.connection === 'closed' || realtime.connection === 'failed') {
            clearVoiceLiveCaption();
          }
        }
        if (realtime === undefined) {
          if (voiceMediaBrowserState.store.state?.sessionId === null) voiceMediaBrowserState.reset();
          if (voiceRealtimeBrowserControls.store.state?.sessionId === null) voiceRealtimeBrowserControls.reset();
          if (interrupted) return;
          this.globalLease?.dispose();
          this.globalClient = undefined;
          void client.stop(false).catch((error: unknown) => {
            reportVoiceRuntimeFailure('Global Voice client stop failed', error);
          });
          return;
        }
        const current = voiceMediaBrowserState.store.state;
        voiceMediaBrowserState.update(() => ({
          sessionId: null,
          phase: current?.sessionId === null ? current.phase : 'connected',
          realtime,
          realtimeOutputInterrupted: current?.sessionId === null ? current.realtimeOutputInterrupted : undefined,
        }));
        voiceRealtimeBrowserControls.update(() => ({
          sessionId: null,
          mute: (muted) => this.controlGlobal(muted ? 'mute' : 'unmute'),
          interrupt: () => {
            client.interruptRealtime();
            this.controlGlobal('interrupt');
            const state = voiceMediaBrowserState.store.state;
            if (state?.sessionId === null)
              voiceMediaBrowserState.update(() => ({ ...state, realtimeOutputInterrupted: true }));
          },
          end: () => {
            clearVoiceLiveCaption();
            client.endRealtime();
            this.controlGlobal('end');
          },
        }));
      };
      client = new VoiceMediaClient(
        this.clientId,
        `global-${crypto.randomUUID()}`,
        lease.transport,
        device,
        onConnection,
        onRealtime,
        lease.realtime,
        (sessionId) => this.openSession?.(sessionId),
        () => {
          const state = voiceMediaBrowserState.store.state;
          if (
            !this.closed &&
            this.globalClient === client &&
            state?.sessionId === null &&
            state.phase === 'connected' &&
            state.realtime?.connection === 'connected'
          )
            void voiceArmedApproval.refresh(voice.host.liveStatus);
        },
        undefined,
        (event) => {
          if (this.closed || this.globalClient !== client) return;
          const ownerSessionId = activeVoiceSession.store.state ?? null;
          const next = applyRealtimeCaptionEvent(event, ownerSessionId, voiceLiveCaption.store.state);
          if (next !== voiceLiveCaption.store.state) setVoiceLiveCaption(next);
        },
        (event) => {
          if (this.closed || this.globalClient !== client) return;
          const ownerSessionId = activeVoiceSession.store.state ?? null;
          const next = applyRealtimeDelegationMessage(event, ownerSessionId, voiceLiveCaption.store.state);
          if (next !== voiceLiveCaption.store.state) setVoiceLiveCaption(next);
        },
      );
      this.globalLease = lease;
      this.globalClient = client;
      client.start(this.focusedSessionId ? this.binding?.(this.focusedSessionId) : undefined);
    } catch (error) {
      if (this.closed || voiceMediaBrowserState.store.state?.sessionId) return;
      const message = error instanceof Error ? error.message : String(error);
      voiceMediaBrowserState.update(() => ({
        sessionId: null,
        phase: 'conflict',
        realtime: { connection: 'failed', listening: false, speaking: false, muted: false, error: message },
      }));
    }
  }

  private controlGlobal(action: 'mute' | 'unmute' | 'interrupt' | 'end'): void {
    void voice.host
      .liveControl({ body: { action } })
      .then((result) => {
        if (!result.ok) throw new Error(result.error);
      })
      .catch((error: unknown) => {
        const state = voiceMediaBrowserState.store.state;
        if (state !== undefined && state.sessionId !== null) return;
        voiceArmedApproval.clear();
        clearVoiceLiveCaption();
        voiceMediaBrowserState.update(() => ({
          sessionId: null,
          phase: 'conflict',
          realtime: {
            connection: 'failed',
            listening: false,
            speaking: false,
            muted: false,
            error: error instanceof Error ? error.message : String(error),
          },
        }));
      });
  }

  private select(sessionId: string | null): void {
    const handoff = voiceMediaHandoff.store.state;
    const owner = activeVoiceSession.store.state;
    if (this.replySessionId) {
      if (!owner && !handoff) return;
      this.releaseReplies(this.replySessionId);
    }
    this.releaseAudioPending ||=
      (this.ownedSessionId !== null || this.handoffActive) && owner === null && handoff === undefined;
    this.ownedSessionId = owner;
    this.handoffActive = handoff !== undefined;
    const generation = ++this.selectionGeneration;
    sessionId =
      handoff?.phase === 'rebinding'
        ? (handoff.targetSessionId ?? null)
        : (sessionId ?? handoff?.sourceSessionId ?? null);
    if (sessionId !== this.boundSessionId && handoff === undefined) {
      clearVoiceLiveCaption();
      this.client?.endRealtime();
    }
    const switchSession = async (): Promise<void> => {
      if (this.closed || generation !== this.selectionGeneration) return;
      if (this.releaseAudioPending) {
        await this.detach();
        await this.device.close();
        this.releaseAudioPending = false;
      }
      if (this.closed || generation !== this.selectionGeneration) return;
      if (sessionId === null) await this.detach();
      else await this.attach(sessionId, generation);
    };
    this.operation = this.operation.then(switchSession, switchSession).then(
      () => undefined,
      (error: unknown) => {
        reportVoiceRuntimeFailure('Voice session switch failed', error);
      },
    );
  }

  private async attach(
    sessionId: string,
    generation: number,
    claimForActivation = false,
    takeoverGeneration?: number,
    replies = false,
  ): Promise<void> {
    if (!replies && this.client !== undefined && this.boundSessionId === sessionId) return;
    await this.detach();
    if (this.closed || generation !== this.selectionGeneration) return;
    let client!: VoiceMediaClient;
    const lease = webLease(sessionId, claimForActivation, takeoverGeneration);
    const reportConnectionState = (phase: VoiceMediaClientConnectionState, error?: unknown): void => {
      if (this.client !== client || this.boundSessionId !== sessionId) return;
      if (this.closed) return;
      lease.connection(client, phase);
      if (phase === 'disconnected') {
        const current = voiceMediaBrowserState.store.state;
        if (current?.sessionId === sessionId) {
          clearVoiceLiveCaption();
          voiceMediaBrowserState.reset();
        }
        return;
      }
      voiceMediaBrowserState.update((current) =>
        current?.sessionId === null && current.realtime !== undefined && current.realtime.connection !== 'failed'
          ? current
          : current?.sessionId === sessionId
            ? { ...current, phase }
            : { sessionId, phase },
      );
      if (phase === 'conflict') this.reportOwnership(sessionId, error, takeoverGeneration);
      else if (phase === 'connected')
        voiceMediaBrowserState.update((current) =>
          current?.sessionId === sessionId
            ? { ...current, ownership: undefined, ownershipConflict: undefined, actions: undefined }
            : current,
        );
    };
    const reportRealtimeState = (realtime: RealtimeBrowserState | undefined): void => {
      if (this.client !== client || this.boundSessionId !== sessionId) return;
      if (realtime === undefined || realtime.connection === 'closed' || realtime.connection === 'failed') {
        clearVoiceLiveCaption();
      }
      const current = voiceMediaBrowserState.store.state;
      if (current?.sessionId !== sessionId) return;
      voiceMediaBrowserState.update(() => ({
        ...current,
        ...(realtime === undefined ? {} : { realtime }),
        ...(realtime === undefined ? { realtime: undefined, realtimeOutputInterrupted: undefined } : {}),
      }));
    };
    client = new VoiceMediaClient(
      this.clientId,
      `connection-${crypto.randomUUID()}`,
      lease.transport,
      replies
        ? {
            capabilities: {
              playback: this.device.capabilities.playback,
              capture: false,
              captureActivity: false,
              autonomousOrchestration: false,
              realtime: false,
            },
            speak: (request, audio) => this.device.speak(request, audio),
            startCapture: async () => {
              throw new Error('Spoken replies do not allow recording.');
            },
            // Unlike capture, output consent cannot migrate to a reconnected lease.
            close: async () => {
              if (this.client === client) this.releaseReplies(sessionId);
            },
          }
        : this.device,
      reportConnectionState,
      reportRealtimeState,
      replies ? undefined : lease.realtime,
      undefined,
      undefined,
      // Only the browser capture device prepares capabilities after connection.
      () => {
        // Retain just the latest local timing mark, without session or device data.
        const mark = 'po.voice.capability_refresh_failed';
        performance.clearMarks(mark);
        performance.mark(mark);
      },
      replies
        ? undefined
        : (event) => {
            if (this.closed || this.client !== client || this.boundSessionId !== sessionId) return;
            const next = applyRealtimeCaptionEvent(event, sessionId, voiceLiveCaption.store.state);
            if (next !== voiceLiveCaption.store.state) setVoiceLiveCaption(next);
          },
      replies
        ? undefined
        : (event) => {
            if (this.closed || this.client !== client || this.boundSessionId !== sessionId) return;
            const next = applyRealtimeDelegationMessage(event, sessionId, voiceLiveCaption.store.state);
            if (next !== voiceLiveCaption.store.state) setVoiceLiveCaption(next);
          },
    );
    this.sessionLease = lease;
    this.client = client;
    this.boundSessionId = sessionId;
    if (!replies && voiceRealtimeBrowserControls.store.state?.sessionId !== null)
      voiceRealtimeBrowserControls.update(() => ({
        sessionId,
        mute: (muted) => client.muteRealtime(muted),
        interrupt: () => {
          client.interruptRealtime();
          const current = voiceMediaBrowserState.store.state;
          if (current?.sessionId === sessionId)
            voiceMediaBrowserState.update(() => ({ ...current, realtimeOutputInterrupted: true }));
        },
        end: () => client.endRealtime(),
      }));
    client.start(this.binding?.(sessionId));
  }

  private reportOwnership(sessionId: string | null, error: unknown, takeoverGeneration?: number): void {
    const conflict =
      error instanceof Error && 'conflict' in error
        ? (error.conflict as import('../../../../../../types/clientMedia').VoiceOwnershipConflict | undefined)
        : undefined;
    if (conflict?.code !== 'VOICE_OWNERSHIP_CONFLICT') return;
    clearVoiceLiveCaption();
    const origin = poClientMetadataFrom({ header: clientMetadata() });
    const standby = origin.status === 'ok' && origin.metadata.deviceId === conflict.owner.deviceId;
    voiceMediaBrowserState.update((current) => ({
      ...(current?.sessionId === sessionId ? current : { sessionId, phase: 'conflict' as const }),
      ownership: {
        kind: takeoverGeneration !== undefined ? 'stale' : standby ? 'standby' : 'conflict',
        ownerName: conflict.owner.deviceName,
        deviceName: origin.status === 'ok' ? origin.metadata.deviceName : undefined,
      },
      ownershipConflict: conflict,
      actions: {
        takeOver: () => {
          void this.retryOwnership(sessionId, conflict.owner.generation);
        },
        retry: () => {
          void this.retryOwnership(sessionId);
        },
      },
    }));
  }

  private async retryOwnership(sessionId: string | null, generation?: number): Promise<void> {
    try {
      if (sessionId === null) {
        voiceArmedApproval.clear();
        const old = this.globalClient;
        this.globalLease?.dispose();
        this.globalClient = undefined;
        await old?.stop(false);
        this.startGlobalClient(true, generation);
      } else {
        await this.prepareSessionActivation(sessionId, generation);
      }
    } catch (error) {
      this.reportOwnership(sessionId, error, generation);
    }
  }

  private async detach(): Promise<void> {
    const client = this.client;
    const sessionId = this.boundSessionId;
    this.sessionLease?.dispose();
    this.sessionLease = undefined;
    this.client = undefined;
    this.boundSessionId = undefined;
    if (sessionId !== undefined && voiceMediaBrowserState.store.state?.sessionId === sessionId)
      voiceMediaBrowserState.reset();
    if (sessionId !== undefined && voiceRealtimeBrowserControls.store.state?.sessionId === sessionId)
      voiceRealtimeBrowserControls.reset();
    if (sessionId !== undefined && voiceLiveCaption.store.state?.ownerSessionId === sessionId) clearVoiceLiveCaption();
    await client?.stop(false);
  }
}

export function startVoiceMediaRuntime(runtime: WebPluginRuntime): () => void {
  let instance = voiceMediaPageRuntime.store.state as PageVoiceMediaRuntime | undefined;
  if (instance === undefined) {
    instance = new PageVoiceMediaRuntime();
    voiceMediaPageRuntime.update(() => instance);
  }
  const sessionId = runtime.mount?.scope === 'session' ? runtime.mount.sessionId : undefined;
  instance.invoke = runtime.invokeServerMethod.bind(runtime);
  instance.binding = runtime.composerSubmitBinding?.bind(runtime);
  if (sessionId) instance.focus(sessionId);
  let mounted = true;
  const unsubscribe = runtime.onBeforeComposerSubmit?.((input) => {
    if (sessionId !== input.sessionId) return;
    const stop = instance.captureSubmission(input);
    return (
      stop &&
      (() => {
        if (mounted) stop();
      })
    );
  });
  if (runtime.openSession) instance.openSession = (sessionId) => runtime.openSession?.(sessionId);
  // Session plugin compositions are route-scoped, but microphone ownership is page-scoped.
  // Capture is page-scoped. Output-only consent is specific to this mounted conversation.
  return () => {
    mounted = false;
    unsubscribe?.();
    if (sessionId) instance.releaseReplies(sessionId);
  };
}
