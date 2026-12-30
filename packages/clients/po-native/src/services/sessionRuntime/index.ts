import { BACKGROUND_CONTEXT, withCancel, type Context } from '@agimon-ai/po-contract/context';
import {
  isUpdateRequired,
  PoSessionContract,
  PoSessionDeliveryContract,
  PoSessionHistoryContract,
  PoSessionPromptReceiptContract,
  PoSessionTargetedSteerContract,
  PoSessionTranscriptContract,
  PoSessionSwitchContract,
  type ActivityRunRequest,
  type GroupedTranscriptPageRequest,
  type ProtocolClient,
  type SessionDeliveryRef,
  type SessionHistoryRef,
  type SessionTranscriptRef,
  type TranscriptItemsRequest,
  type TranscriptPageRequest,
} from '@agimon-ai/po-core/sessionProtocol';
import {
  applySessionFrame,
  bindSessionDelivery,
  bindRailSummary,
  bindSessionProtocol,
  bindSettingClient,
  bindThreadReader,
  captureComposerSubmit,
  composerSubmitBinding,
  createPagedTranscript,
  hasSessionProtocol,
  heldVoiceSessions,
  refreshSessionFacts,
  localHostId,
  NATIVE_TRANSCRIPT_BYTE_BUDGET,
  newClientRequestId,
  queueFollowUpWithAck,
  releaseProtocolTranscript,
  submitMessageWithAck,
} from '@agimon-ai/po-web-dashboard/core';
import { Store } from '@tanstack/store';
import { Console, Effect, type Fiber } from 'effect';
import { AppState } from 'react-native';

// Only the focused, interactive binding can supply optional room capabilities.
export const collaborationClients = new Store<Record<string, { client: ProtocolClient; localId: string }>>({});

/** Back off failed opens without disconnecting an already active link or voice session. */
const RECONNECT_MS = 700;
const MAX_RECONNECT_MS = 30_000;

/**
 * Runs a session command only while that session's protocol is bound. The store's senders throw
 * synchronously otherwise, and in a release build an uncaught throw from a press or frame handler
 * kills the app. Returns false when the command was not sent.
 */
export function whenConnected(sessionId: string | null, run: () => void): boolean {
  if (sessionId === null || !hasSessionProtocol(sessionId)) return false;
  run();
  return true;
}

/** Only direct typed sends may interrupt playback. Room arbitration has its own admission path. */
export function submitNativePrompt(
  message: string,
  images: Parameters<typeof submitMessageWithAck>[1],
  sessionId: string,
  ordinary: boolean,
  currentOwner: () => boolean,
  targetOperationId?: string,
): Promise<boolean> {
  if (!ordinary) return queueFollowUpWithAck(message, images, sessionId);
  if (message.trimStart().startsWith('/')) return submitMessageWithAck(message, images, sessionId);
  const clientRequestId = newClientRequestId();
  const actor = currentOwner() && composerSubmitBinding(sessionId);
  const source = collaborationClients.state[sessionId];
  const accepted =
    actor &&
    source &&
    captureComposerSubmit({ sessionId, clientRequestId, actorId: actor.actorId, submissionKind: 'ordinary_submit' });
  return submitMessageWithAck(
    message,
    images,
    sessionId,
    clientRequestId,
    () => {
      if (
        accepted &&
        collaborationClients.state[sessionId] === source &&
        currentOwner() &&
        composerSubmitBinding(sessionId) === actor
      )
        accepted();
    },
    targetOperationId,
  );
}

export type SessionFrameHandler = (sessionId: string, frame: Record<string, unknown>, replay: boolean) => void;

export interface SessionRuntime {
  readonly client: ProtocolClient;
  /** Points the runtime at the visible session, or at none. */
  focus(sessionId: string | null): void;
  watchChildSessionTranscript(sessionId: string): () => void;
  stop(): void;
}

/** Port of po-web protocolRuntime over a client the connection service owns. No telemetry. */
export function startSessionRuntime(
  client: ProtocolClient,
  onFrame: SessionFrameHandler = (sessionId, frame, replay) => applySessionFrame(sessionId, frame, { replay }),
  hostId?: string,
  onToolFrame?: SessionFrameHandler,
  canConnect: () => boolean = () => AppState.currentState === 'active',
  onConnectError?: (error: unknown) => void,
  saved?: {
    windows: Map<string, ReturnType<typeof createPagedTranscript>>;
    owns(id: string): boolean;
  },
  /** Hears every app state change; the app lends its one shared listener. */
  onAppStateChange: (listener: () => void) => () => void = (listener) => {
    const subscription = AppState.addEventListener('change', listener);
    return () => subscription.remove();
  },
): SessionRuntime {
  const children = new Map<string, number>();
  const transcripts = new Map<string, ReturnType<typeof createPagedTranscript>>();
  const bindings = new Map<string, { release(): void; observer: boolean }>();
  let focused: string | null = null;
  let retry: Fiber.Fiber<void> | undefined;
  let stopped = false;
  let attempts = 0;
  let pendingRetry: (() => void) | undefined;

  const schedule = (action: () => void): void => {
    pendingRetry = action;
    if (retry !== undefined || stopped || client.updateRequired || !canConnect()) return;
    const delay = Math.min(MAX_RECONNECT_MS, RECONNECT_MS * 2 ** Math.min(attempts++, 6));
    retry = Effect.sleep(delay).pipe(
      Effect.map(() => {
        retry = undefined;
        const next = pendingRetry;
        pendingRetry = undefined;
        next?.();
      }),
      Effect.runFork,
    );
  };

  const release = (id: string): void => {
    const previous = bindings.get(id);
    bindings.delete(id);
    previous?.release();
    const transcript = transcripts.get(id);
    if (stopped || client.updateRequired || (id !== focused && !children.has(id))) {
      transcripts.delete(id);
      if (!stopped && !client.updateRequired && transcript && saved?.owns(id)) {
        transcript.detachReader();
        saved.windows.set(id, transcript);
      } else transcript?.dispose();
      releaseProtocolTranscript(id);
    } else transcript?.detachReader();
  };
  const releaseAll = () => {
    for (const id of transcripts.keys()) release(id);
  };
  const reconcile = () => {
    if (stopped || client.updateRequired) return;
    for (const id of transcripts.keys()) {
      const binding = bindings.get(id);
      if ((binding && binding.observer !== (id !== focused)) || (id !== focused && !children.has(id))) release(id);
    }
    if (focused !== null && !bindings.has(focused)) open(focused);
    for (const id of children.keys()) if (!bindings.has(id)) open(id);
  };
  /** Binds one session. Replace transport resources without losing a detached window. */
  const open = (sessionId: string): void => {
    const observer = sessionId !== focused;
    const localId = hostId === undefined ? sessionId : localHostId(hostId, sessionId);
    const ref = client.hold(PoSessionContract, { sessionId: localId });
    let transcriptRef: SessionTranscriptRef | undefined;
    let historyRef: SessionHistoryRef | undefined;
    let deliveryRef: SessionDeliveryRef | undefined;
    let releaseDelivery: (() => void) | undefined;
    const lifetime = withCancel(BACKGROUND_CONTEXT);
    const reader = {
      readTranscriptPage: (request: TranscriptPageRequest, ctx?: Context) =>
        ref.readTranscriptPage(request, ctx?.abortSignal === undefined ? undefined : { signal: ctx.abortSignal }),
      ...(typeof client.get === 'function'
        ? {
            readGroupedTranscriptPage: async (request: GroupedTranscriptPageRequest, ctx?: Context) => {
              if (transcriptRef === undefined || transcriptRef.status === 'gone') {
                transcriptRef = await client.get(PoSessionTranscriptContract, { sessionId: localId });
              }
              return transcriptRef.readGroupedTranscriptPage(
                request,
                ctx?.abortSignal === undefined ? undefined : { signal: ctx.abortSignal },
              );
            },
            // `po.session.history@1`: turn-aligned item pages and cut-run middles, tried before grouped pages.
            readTranscriptItems: async (request: TranscriptItemsRequest, ctx?: Context) => {
              if (historyRef === undefined || historyRef.status === 'gone') {
                historyRef = await client.get(PoSessionHistoryContract, { sessionId: localId });
              }
              return historyRef.readTranscriptItems(
                request,
                ctx?.abortSignal === undefined ? undefined : { signal: ctx.abortSignal },
              );
            },
            readActivityRun: async (request: ActivityRunRequest, ctx?: Context) => {
              if (historyRef === undefined || historyRef.status === 'gone') {
                historyRef = await client.get(PoSessionHistoryContract, { sessionId: localId });
              }
              return historyRef.readActivityRun(
                request,
                ctx?.abortSignal === undefined ? undefined : { signal: ctx.abortSignal },
              );
            },
          }
        : {}),
    };
    const existing = transcripts.get(sessionId) ?? saved?.windows.get(sessionId);
    saved?.windows.delete(sessionId);
    existing?.attachReader(reader, { preserveDetached: true, context: lifetime.context });
    const transcript =
      existing ??
      createPagedTranscript(
        sessionId,
        reader,
        onFrame,
        lifetime.context,
        undefined,
        (id, frame, replay) => {
          if (id === focused) onToolFrame?.(id, frame, replay);
        },
        {
          byteBudget: NATIVE_TRANSCRIPT_BYTE_BUDGET,
        },
      );
    transcripts.set(sessionId, transcript);
    const releaseThreads = observer ? undefined : bindThreadReader(sessionId, reader, lifetime.context);
    const releaseSettings =
      !observer && typeof client.get === 'function' && typeof bindSettingClient === 'function'
        ? bindSettingClient(sessionId, async () => {
            await ref.ready;
            return client.get(PoSessionSwitchContract, { sessionId: localId });
          })
        : undefined;
    const releaseCommands = observer
      ? undefined
      : bindSessionProtocol(
          sessionId,
          ref,
          (frame) => onFrame(sessionId, frame, false),
          async (clientRequestId) => {
            const receipt = await client.get(PoSessionPromptReceiptContract, { sessionId: localId });
            try {
              return await receipt.lookupReceipt({ clientRequestId }, { signal: lifetime.context.abortSignal });
            } finally {
              receipt.release();
            }
          },
          () => client.get(PoSessionTargetedSteerContract, { sessionId: localId }),
        );
    const source = { client, localId };
    let live = false;
    const stops: Array<() => void> = [];
    const binding = {
      observer,
      release: () => {
        if (collaborationClients.state[sessionId] === source)
          collaborationClients.setState((current) => {
            const next = { ...current };
            delete next[sessionId];
            return next;
          });
        lifetime.cancel(new Error('The session binding was replaced.'));
        for (const stop of stops) stop();
        releaseDelivery?.();
        releaseDelivery = undefined;
        releaseSettings?.();
        releaseCommands?.();
        releaseThreads?.();
        deliveryRef?.release();
        deliveryRef = undefined;
        transcriptRef?.release();
        transcriptRef = undefined;
        historyRef?.release();
        historyRef = undefined;
        ref.release();
      },
    };
    bindings.set(sessionId, binding);
    const lost = (error?: unknown): void => {
      if (bindings.get(sessionId) !== binding) return;
      // Code older than the server's contracts fails the same way on every retry.
      if (isUpdateRequired(error)) {
        client.reportError(error);
        return;
      }
      if (error !== undefined) Console.Console.defaultValue().warn('Session runtime binding lost:', error);
      release(sessionId);
      // Without a link, the reconnect binds the focused session again.
      if (client.connected)
        schedule(() => {
          reconcile();
        });
    };
    stops.push(
      ref.onStatus((status) => {
        if (status === 'live') {
          live = true;
          attempts = 0;
        } else if (status === 'gone') lost(ref.error);
        else if (status === 'loading' && live) lost();
      }),
      // A session process can restart while the device-to-hub socket stays open.
      ref.alive.subscribe((alive) => {
        if (alive === false) lost();
      }),
      ref.state.subscribe((state) => {
        if (state && bindings.get(sessionId) === binding) transcript.publish(state);
      }),
    );
    void (async () => {
      try {
        await ref.ready;
        if (bindings.get(sessionId) !== binding) return;
        await transcript.initialize();
        if (bindings.get(sessionId) !== binding) return;
        onFrame(sessionId, { type: 'bridge_status', state: 'attached' }, false);
        if (observer) return;
        if (typeof client.get === 'function') stops.push(bindRailSummary(client, sessionId, localId));
        if (typeof client.get === 'function')
          collaborationClients.setState((current) => ({ ...current, [sessionId]: source }));
        refreshSessionFacts(sessionId);
        if (typeof client.get === 'function' && typeof bindSessionDelivery === 'function') {
          const ensureDelivery = async (): Promise<SessionDeliveryRef> => {
            if (deliveryRef === undefined || deliveryRef.status === 'gone') {
              deliveryRef = await client.get(PoSessionDeliveryContract, { sessionId: localId });
            }
            return deliveryRef;
          };
          releaseDelivery = bindSessionDelivery(
            sessionId,
            hostId ?? 'local',
            {
              prepare: ensureDelivery,
              submit: async (request) => (await ensureDelivery()).submit(request),
              lookupReceipt: async (request) => (await ensureDelivery()).lookupReceipt(request),
            },
            () => bindings.get(sessionId) === binding && client.connected && live,
          );
        }
      } catch (error) {
        lost(error);
      }
    })();
  };

  const connect = async (): Promise<void> => {
    if (stopped || client.updateRequired) return;
    if (!canConnect()) {
      schedule(() => void connect());
      return;
    }
    try {
      await client.connect();
      if (stopped) return;
      attempts = 0;
      reconcile();
    } catch (error) {
      if (stopped) return;
      if (onConnectError) onConnectError(error);
      else Console.Console.defaultValue().warn('Session runtime connect failed:', error);
      if (stopped) return;
      if (focused !== null && !transcripts.has(focused)) releaseProtocolTranscript(focused);
      schedule(() => void connect());
    }
  };

  const stopConnectionWatch = client.onConnectionStateChange((change) => {
    if (stopped) return;
    if (change.state === 'update_required') {
      retry?.interruptUnsafe();
      retry = undefined;
      pendingRetry = undefined;
      releaseAll();
    } else if (change.state === 'disconnected') {
      releaseAll();
      schedule(() => void connect());
    }
  });

  const resume = (): void => {
    if (stopped || client.updateRequired) return;
    if (!canConnect()) {
      retry?.interruptUnsafe();
      retry = undefined;
      return;
    }
    if (retry !== undefined) return;
    const action = pendingRetry;
    pendingRetry = undefined;
    if (action) action();
    else if (!client.connected) void connect();
  };
  const stopForeground = onAppStateChange(resume);
  const voiceHolds = heldVoiceSessions.subscribe(resume);
  void connect();

  return {
    client,
    focus(sessionId) {
      if (sessionId === focused) return;
      focused = sessionId;
      reconcile();
    },
    watchChildSessionTranscript(id) {
      children.set(id, (children.get(id) ?? 0) + 1);
      reconcile();
      let released = false;
      return () => {
        if (released) return;
        released = true;
        const count = children.get(id) ?? 0;
        if (count <= 1) children.delete(id);
        else children.set(id, count - 1);
        reconcile();
      };
    },
    stop() {
      if (stopped) return;
      stopped = true;
      retry?.interruptUnsafe();
      pendingRetry = undefined;
      stopForeground();
      voiceHolds.unsubscribe();
      stopConnectionWatch();
      releaseAll();
      client.dispose();
    },
  };
}
