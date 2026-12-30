import { BACKGROUND_CONTEXT, withCancel, type Context } from '@agimon-ai/po-contract/context';
import { createProtocolClient, type ProtocolClient } from '@agimon-ai/po-core/protocolTransport';
import {
  isPoProtocolError,
  isUpdateRequired,
  PoSessionContract,
  PoSessionCollaborationAddressedContract,
  PoSessionCollaborationContract,
  PoSessionCollaborationDataContract,
  PoSessionCollaborationDeliveryContract,
  PoSessionConsultContract,
  PoSessionDeliveryContract,
  PoSessionHistoryContract,
  PoSessionPromptReceiptContract,
  PoSessionTargetedSteerContract,
  PoSessionTranscriptContract,
  PoSessionSwitchContract,
  type ActivityRunRequest,
  type GroupedTranscriptPageRequest,
  type SessionDeliveryRef,
  type SessionHistoryRef,
  type SessionTranscriptRef,
  type TranscriptItemsRequest,
  type TranscriptPageRequest,
} from '@agimon-ai/po-core/sessionProtocol';
import { bindPanelReads } from '@agimon-ai/po-core/web';
import { PO_CLOUD_HOST_ID } from '@agimon-ai/po-core/web';
import { localHostId, markUpdateRequired, qualifyHostId, recordBrowserPerformance } from '@agimon-ai/po-web-dashboard';
import { onHubConnected } from '@agimon-ai/po-web-dashboard';
import { setSessionModelMissing } from '@agimon-ai/po-web-dashboard';
import { saveComposerDrafts } from '@agimon-ai/po-web-dashboard';
import { restoreSealedSession, rememberedHostChannelKey, onSealedSignInRequired } from '@agimon-ai/po-web-dashboard';
import { createProtocolLink, protocolSocketUrl } from '@agimon-ai/po-web-dashboard';
import {
  bindCollaboration,
  bindComposerActor,
  revokeComposerAccess,
  bindSessionDelivery,
  bindSettingClient,
  bindRailSummary,
  bindSessionProtocol,
} from '@agimon-ai/po-web-dashboard';
import { createPagedTranscript } from '@agimon-ai/po-web-dashboard';
import { releaseProtocolTranscript, applySessionFrame, refreshSessionFacts } from '@agimon-ai/po-web-dashboard';
import { bindThreadReader } from '@agimon-ai/po-web-dashboard';
import { sealedHttpSession, sessionsStore, splitHostId, whenTranscriptVisible } from '@agimon-ai/po-web-dashboard';
import { createReconnectSupervisor, type ReconnectSupervisorOptions } from '@agimon-ai/po-web-dashboard/core';
import { Effect, Fiber, Number as EffectNumber } from 'effect';

import { currentClientMetadata, initializeClientIdentity, refreshClientDeviceName } from '../lib/clientIdentity';
import { clientLogger } from '../lib/clientLogger';
import { scheduleTail } from './tailScheduler';
import { attachTranscriptHistory } from './transcriptHistory';

/** Default first delay for session registration and host retry backoff. */
export const PROTOCOL_RECONNECT_BASE_MS = 700;
/** Default upper bound for session registration and host retry backoff. */
export const PROTOCOL_RECONNECT_MAX_MS = 30_000;
/** Default equal-jitter ratio: randomizes delays across [base/2, base]. */
export const DEFAULT_JITTER_RATIO = 0.5;

/** Injectable backoff timing and jitter source for session registration and host retries. */
export interface RetryBackoffBudget {
  readonly baseMs?: number;
  readonly maxMs?: number;
  /** Fraction of the capped delay randomized below it (0 disables jitter, 0.5 uses equal jitter). */
  readonly jitterRatio?: number;
  /** Random source returning a value in [0, 1). */
  readonly random?: () => number;
}

/** Injectable recovery budgets for the protocol runtime. */
export interface ProtocolRecoveryOptions {
  /** Socket redial timing. Defaults to the shared reconnect supervisor's. */
  readonly reconnect?: Omit<ReconnectSupervisorOptions, 'attempt'>;
  /** Backoff budget for focused session registration retries, independent of socket reconnect count. */
  readonly registration?: RetryBackoffBudget;
}

/** Computes a jittered exponential backoff delay bounded by `maxMs`. */
export function computeRetryDelayMs(attempt: number, budget: RetryBackoffBudget = {}): number {
  const baseMs = budget.baseMs ?? PROTOCOL_RECONNECT_BASE_MS;
  const maxMs = budget.maxMs ?? PROTOCOL_RECONNECT_MAX_MS;
  const jitterRatio = EffectNumber.clamp(budget.jitterRatio ?? DEFAULT_JITTER_RATIO, { minimum: 0, maximum: 1 });
  const random = budget.random ?? Math.random;
  const safeAttempt = Math.max(0, Math.floor(attempt));
  const capped = Math.min(maxMs, baseMs * 2 ** Math.min(safeAttempt, 30));
  const sample = EffectNumber.clamp(random(), { minimum: 0, maximum: 1 });
  return Math.round(capped * (1 - jitterRatio + jitterRatio * sample));
}
/** Set once a tab reloads because the server needs newer code, so a stale cached page cannot reload forever. */
const MISMATCH_RELOAD_KEY = 'po.protocol-mismatch-reload';

/** Claims this tab's one mismatch reload; without readable storage it never reloads. */
function claimMismatchReload(): boolean {
  try {
    if (sessionStorage.getItem(MISMATCH_RELOAD_KEY)) return false;
    sessionStorage.setItem(MISMATCH_RELOAD_KEY, '1');
    return true;
  } catch {
    // Without a persistent marker an automatic reload could loop indefinitely.
    clientLogger.warn('Protocol reload guard unavailable. Refresh the page manually to update.');
    return false;
  }
}

function clearMismatchReload(): void {
  try {
    sessionStorage.removeItem(MISMATCH_RELOAD_KEY);
  } catch (error) {
    // Keep the connection; a retained marker prevents a reload loop.
    clientLogger.warn('Could not clear the protocol reload marker. A manual refresh may be needed.', error);
  }
}

/** Passed only when the same admitted session changes between live and saved history. */
export interface TranscriptHandoff {
  sessionId: string;
  detach?: () => void;
  transcript?: ReturnType<typeof createPagedTranscript>;
}

export interface ProtocolRuntime {
  readonly client: ProtocolClient;
  /** Points the runtime at the session the page is showing, or at none. */
  focus(sessionId: string | null, handoff?: TranscriptHandoff): void;
  stop(): void;
}

/** Explicit host capabilities, never borrowed from the focused host's global channel. */
export interface HostProtocolRuntime {
  hostId: string;
  sessionKey?: string;
  openLink: ReturnType<typeof createProtocolLink>;
  onAuthClose?: (code: 4401 | 4403) => boolean;
  accessDenied?: () => Promise<boolean>;
  /** Asked after a failed dial, because a browser hides why an upgrade was refused. */
  modelMissing?: () => Promise<boolean>;
  restore: (refresh?: boolean) => Promise<boolean>;
  onSignInRequired: typeof onSealedSignInRequired;
}

/** Only an explicit missing route admits a legacy paired host. */
async function probeClientDevices(): Promise<boolean> {
  const response = await sealedHttpSession.fetch('/api/client-devices', { method: 'GET' });
  if (response.status === 404) return false;
  // Like native, a teammate sends the preface without reading the owner's device list.
  if (response.status === 403) return true;
  if (!response.ok) throw new Error(`Client device probe failed (${response.status}).`);
  const body: unknown = await response.json();
  if (typeof body === 'object' && body !== null && 'devices' in body && Array.isArray(body.devices)) {
    const own = body.devices.find(
      (device: unknown) =>
        typeof device === 'object' &&
        device !== null &&
        'deviceId' in device &&
        device.deviceId === currentClientMetadata().deviceId,
    );
    if (own && typeof own.nameUpdatedAt === 'number')
      await (await initializeClientIdentity()).updateName(own.deviceName, own.nameUpdatedAt);
  }
  return true;
}

// Track ownership across reconnects, not just the lifetime of a particular reference.
const writers = new Map<string, number>();
const observers = new Map<string, (busy: boolean) => void>();

export function observeProtocolOwnership(sessionId: string, sync: (busy: boolean) => void): () => void {
  observers.set(sessionId, sync);
  sync(writers.has(sessionId));
  return () => observers.delete(sessionId);
}

function changeWriters(sessionId: string, delta: 1 | -1): void {
  const count = (writers.get(sessionId) ?? 0) + delta;
  if (count) writers.set(sessionId, count);
  else writers.delete(sessionId);
  observers.get(sessionId)?.(count > 0);
}

/** Runs the protocol client and session binding for the visible session. */
export function startProtocolRuntime(
  location: Location = window.location,
  onFrame: (sessionId: string, frame: Record<string, unknown>, replay: boolean) => void = (sessionId, frame, replay) =>
    applySessionFrame(sessionId, frame, { replay, scheduleTail }),
  onToolFrame?: typeof onFrame,
  host?: HostProtocolRuntime,
  mode: 'interactive' | 'readOnly' = 'interactive',
  recovery?: ProtocolRecoveryOptions,
): ProtocolRuntime {
  const interactive = mode === 'interactive';
  const openLink =
    host?.openLink ??
    createProtocolLink(protocolSocketUrl(location), undefined, {
      current: currentClientMetadata,
      ...(rememberedHostChannelKey() === undefined ? {} : { probe: probeClientDevices }),
    });
  let dial = 0;
  let renewable = false;
  const client = createProtocolClient({
    name: 'browser',
    openLink() {
      const attempt = ++dial;
      renewable = false;
      return openLink((code) => {
        if (attempt !== dial || stopped) return;
        if (code === 4403) {
          revoke();
          host?.onAuthClose?.(code);
        } else if (code === 4401 && host?.onAuthClose?.(code)) revoke();
        else renewable = code === 4401;
      });
    },
  });
  let detachHistory: (() => void) | undefined;
  let connectedOnce = false;
  let windowOwner: ReturnType<typeof createPagedTranscript> | undefined;
  let current: { release(): void } | undefined;
  let focused: string | null = null;
  let registrationFiber: Fiber.Fiber<void> | undefined;
  let registrationAttempt = 0;
  let stopped = false;
  let signInRequired = false;
  let attempted = false;
  const reconnect = createReconnectSupervisor({ ...recovery?.reconnect, attempt: () => void connect() });
  const stopSignInWatch = (host?.onSignInRequired ?? onSealedSignInRequired)(() => {
    signInRequired = true;
    if (interactive && focused) bindComposerActor(focused, null);
    clearAllRetries();
    release(true);
    client.dispose();
  });

  const clearRegistrationRetry = (reset = false): void => {
    if (registrationFiber !== undefined) {
      const fiber = registrationFiber;
      registrationFiber = undefined;
      fiber.pipe(Fiber.interrupt, Effect.runFork);
    }
    if (reset) registrationAttempt = 0;
  };

  /** Ends every retry for good: a stop, a required sign-in and a required update are all final. */
  const clearAllRetries = (): void => {
    reconnect.dispose();
    clearRegistrationRetry(true);
  };

  const scheduleRegistration = (action: () => void): void => {
    clearRegistrationRetry();
    if (!stopped && !signInRequired && !client.updateRequired) {
      const delay = computeRetryDelayMs(registrationAttempt++, recovery?.registration);
      const fiber = Effect.runFork(
        Effect.sleep(delay).pipe(
          Effect.andThen(
            Effect.sync(() => {
              if (registrationFiber !== fiber) return;
              registrationFiber = undefined;
              action();
            }),
          ),
        ),
      );
      registrationFiber = fiber;
    }
  };

  const release = (terminal = false): void => {
    const previous = current;
    current = undefined;
    previous?.release();
    if (terminal) {
      detachHistory?.();
      detachHistory = undefined;
      windowOwner?.dispose();
      windowOwner = undefined;
      if (focused !== null) releaseProtocolTranscript(focused);
    } else if (previous) {
      if (detachHistory) windowOwner?.detachLive();
      else windowOwner?.detachReader();
    }
  };

  /** Binds one session. Replace transport resources without losing a detached window. */
  const open = (sessionId: string): void => {
    release();
    const localId = host === undefined ? sessionId : localHostId(host.hostId, sessionId);
    const ref = client.hold(PoSessionContract, { sessionId: localId });
    let transcriptRef: SessionTranscriptRef | undefined;
    let historyRef: SessionHistoryRef | undefined;
    let deliveryRef: SessionDeliveryRef | undefined;
    let releaseDelivery: (() => void) | undefined;
    let deliveryUnsupported = false;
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
    if (!host && !splitHostId(sessionId)) {
      if (!detachHistory) {
        const history: TranscriptHandoff = { sessionId, transcript: windowOwner };
        detachHistory = attachTranscriptHistory(history, onFrame, onToolFrame);
        windowOwner = history.transcript;
      }
    } else windowOwner?.attachReader(reader, { preserveDetached: true, context: lifetime.context });
    const transcript =
      windowOwner ??
      createPagedTranscript(sessionId, reader, onFrame, lifetime.context, recordBrowserPerformance, onToolFrame);
    windowOwner = transcript;
    const releaseThreads = interactive
      ? bindThreadReader(sessionId, reader, lifetime.context, recordBrowserPerformance)
      : undefined;
    const releaseSettings =
      interactive && typeof client.get === 'function' && typeof bindSettingClient === 'function'
        ? bindSettingClient(sessionId, async () => {
            await ref.ready;
            return client.get(PoSessionSwitchContract, { sessionId: localId });
          })
        : undefined;
    const releaseCommands = interactive
      ? bindSessionProtocol(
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
        )
      : undefined;
    let live = false;
    const stops: Array<() => void> = [];
    const binding = {
      release: () => {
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
    current = binding;
    const lost = (error?: unknown): void => {
      if (current !== binding) return;
      // Code older than the server's contracts fails the same way on every retry.
      if (isUpdateRequired(error)) {
        client.reportError(error);
        return;
      }
      release();
      // Without a link, the reconnect binds the focused session again.
      if (client.connected)
        scheduleRegistration(() => {
          if (focused !== null && current === undefined) open(focused);
        });
    };
    stops.push(
      ref.onStatus((status) => {
        if (status === 'live') live = true;
        else if (status === 'gone') lost(ref.error);
        else if (status === 'loading' && live) lost();
      }),
      // A session process can restart while the socket stays open; its new runtime is a new object.
      ref.alive.subscribe((alive) => {
        if (alive === false) lost();
      }),
      ref.state.subscribe((state) => {
        if (!state || current !== binding) return;
        // Paged replay commits projections directly, bypassing the live frame filter.
        if (!interactive && state.presentation) {
          transcript.publish({ ...state, presentation: { ...state.presentation, projections: [] } });
        } else transcript.publish(state);
      }),
    );
    void (async () => {
      try {
        await ref.ready;
        if (current !== binding) return;
        if (interactive) stops.push(bindPanelReads(sessionId));
        // HTTP initialization follows visibility. Only a reconnect must reconcile a missed tail.
        if (!detachHistory) await transcript.initialize();
        else if (connectedOnce) stops.push(whenTranscriptVisible(sessionId, () => void transcript.initialize()));
        if (current !== binding) return;
        connectedOnce = true;
        registrationAttempt = 0;
        if (!interactive) return;
        onFrame(sessionId, { type: 'bridge_status', state: 'attached' }, false);
        refreshSessionFacts(sessionId);
        if (typeof client.get === 'function') stops.push(bindRailSummary(client, sessionId, localId));
        if (typeof client.get === 'function') {
          // Optional on older and mirrored routes. Discard late references on focus changes.
          void (async () => {
            const params = { sessionId: localId };
            const refs: Array<{ release(): void }> = [];
            const unavailable = (error: unknown): undefined => {
              if (current === binding && !(isPoProtocolError(error) && error.code === 'not_found'))
                clientLogger.warn('Optional session collaboration is unavailable.');
              return undefined;
            };
            try {
              const data = await client.get(PoSessionCollaborationDataContract, params);
              refs.push(data);
              if (current !== binding) return;
              const journal = await client.get(PoSessionCollaborationContract, params);
              refs.push(journal);
              if (current !== binding) return;
              const delivery = await client.get(PoSessionCollaborationDeliveryContract, params);
              refs.push(delivery);
              if (current !== binding) return;
              const addressed = await client.get(PoSessionCollaborationAddressedContract, params).catch(unavailable);
              if (addressed) refs.push(addressed);
              if (current !== binding) return;
              // Cloud does not admit distinct-profile consults, including rooms without a profile.
              const node = host?.hostId !== PO_CLOUD_HOST_ID && !sessionId.startsWith(PO_CLOUD_HOST_ID + '/');
              const consult = node ? await client.get(PoSessionConsultContract, params).catch(unavailable) : undefined;
              if (consult) refs.push(consult);
              if (current !== binding) return;
              stops.push(bindCollaboration({ sessionId, localId, data, journal, delivery, addressed, node, consult }));
              for (const held of refs.splice(0)) stops.push(() => held.release());
            } catch (error) {
              unavailable(error);
            } finally {
              for (const held of refs) held.release();
            }
          })();
          const canDrain = () =>
            !deliveryUnsupported &&
            current === binding &&
            client.connected &&
            live &&
            sessionsStore.state.byId[sessionId]?.canInteract !== false;
          const ensureDelivery = async (): Promise<SessionDeliveryRef> => {
            if (deliveryRef === undefined || deliveryRef.status === 'gone') {
              try {
                const delivery = await client.get(PoSessionDeliveryContract, { sessionId: localId });
                if (current !== binding) {
                  delivery.release();
                  throw new Error('The delivery binding was replaced.');
                }
                deliveryRef = delivery;
              } catch (error) {
                // A host that does not serve durable delivery answers not_found: stop draining here quietly.
                if (isPoProtocolError(error) && error.code === 'not_found') {
                  deliveryUnsupported = true;
                }
                throw error;
              }
            }
            return deliveryRef;
          };
          releaseDelivery = bindSessionDelivery(
            sessionId,
            host?.hostId ?? 'local',
            {
              prepare: ensureDelivery,
              submit: async (request) => {
                const delivery = await ensureDelivery();
                if (!canDrain()) throw new Error('The delivery binding is inactive.');
                return delivery.submit(request);
              },
              lookupReceipt: async (request) => {
                const delivery = await ensureDelivery();
                if (!canDrain()) throw new Error('The delivery binding is inactive.');
                return delivery.lookupReceipt(request);
              },
            },
            canDrain,
          );
        }
      } catch (error) {
        // A replacement process may not have published its registry record yet.
        lost(error);
      }
    })();
  };

  const checkModel = async (): Promise<void> => {
    const sessionId = focused;
    if (sessionId === null || !host?.modelMissing) return;
    try {
      const missing = await host.modelMissing();
      if (!stopped && focused === sessionId && !client.connected) setSessionModelMissing(sessionId, missing);
    } catch {
      // The reason is unknown, so keep what is shown; the scheduled reconnect asks again.
      clientLogger.debug('Session setup check unavailable.');
    }
  };

  const connect = async (): Promise<void> => {
    if (stopped || signInRequired) return;
    const started = performance.now();
    try {
      // Startup already established the channels before API consumers mounted.
      const refresh = attempted;
      attempted = true;
      const restored =
        host === undefined
          ? rememberedHostChannelKey() === undefined || (await restoreSealedSession(refresh))
          : await host.restore(refresh);
      if (!restored) {
        reconnect.schedule();
        return;
      }
      if (stopped || signInRequired) return;
      // Browser upgrade errors hide HTTP status. Recheck only the socket's authenticated route.
      if (dial > 0 && !renewable) {
        const denied =
          host === undefined
            ? (await sealedHttpSession.fetch('/api/ws', { method: 'GET', cache: 'no-store' })).status === 403
            : await host.accessDenied?.();
        if (stopped || signInRequired) return;
        if (denied) return revoke();
      }
      await client.connect();
      if (stopped || signInRequired) return;
      reconnect.succeeded();
      if (focused !== null) setSessionModelMissing(focused, false);
      if (interactive && host === undefined && rememberedHostChannelKey() === undefined) {
        // Legacy hosts may lack the registry. A name refresh must not interrupt an admitted session.
        void refreshClientDeviceName(() => sealedHttpSession.fetch('/api/client-devices', { method: 'GET' })).catch(
          () => clientLogger.debug('Client device name refresh unavailable.'),
        );
      }
      recordBrowserPerformance({ name: 'web.browser.protocol_ready', duration_ms: performance.now() - started });
      if (focused !== null && current === undefined) open(focused);
    } catch (error) {
      if (stopped || signInRequired || client.updateRequired) return;
      if (isUpdateRequired(error)) return client.reportError(error);
      recordBrowserPerformance({ name: 'web.browser.reconnect' });
      if (focused !== null && !windowOwner) releaseProtocolTranscript(focused);
      reconnect.schedule();
      void checkModel();
    }
  };

  client.onConnectionStateChange((change) => {
    if (stopped) return;
    if (change.state === 'update_required') {
      clearAllRetries();
      release(true);
      recordBrowserPerformance({ name: 'web.browser.update_required' });
      // A secondary host must not reload or disconnect the other hosts' cockpit.
      if (host !== undefined) {
        markUpdateRequired(host.hostId);
        return;
      }
      // One reload picks up the new bundle; unsent text is kept first, as a bundle update does.
      if (claimMismatchReload()) {
        saveComposerDrafts();
        location.reload();
      }
    } else if (change.state === 'disconnected') {
      release();
      clearRegistrationRetry(true);
      reconnect.schedule();
    }
  });
  // A live hub proves this code matches the server, so a later update may reload again.
  const stopHubWatch = host === undefined ? onHubConnected(clearMismatchReload) : () => undefined;

  const stop = (): void => {
    if (stopped) return;
    stopped = true;
    if (focused !== null) setSessionModelMissing(focused, false);
    clearAllRetries();
    stopHubWatch();
    stopSignInWatch();
    release(true);
    if (interactive && focused !== null) changeWriters(host?.sessionKey ?? focused, -1);
    client.dispose();
  };
  const revoke = (): void => {
    if (interactive && focused !== null)
      void revokeComposerAccess(focused).catch((error: unknown) =>
        clientLogger.warn('Failed to persist revoked outbox.', error),
      );
    stop();
  };
  void connect();

  return {
    client,
    focus(sessionId, handoff) {
      if (stopped || signInRequired) return;
      if (host !== undefined && sessionId !== null)
        sessionId = qualifyHostId(host.hostId, localHostId(host.hostId, sessionId));
      if (sessionId === focused) return;
      clearRegistrationRetry(true);
      const previous = focused;
      if (handoff && previous === handoff.sessionId && windowOwner) {
        release();
        handoff.detach = detachHistory;
        detachHistory = undefined;
        handoff.transcript = windowOwner;
        windowOwner = undefined;
        releaseProtocolTranscript(previous);
      } else release(true);
      if (handoff && sessionId === handoff.sessionId) {
        detachHistory = handoff.detach;
        handoff.detach = undefined;
        windowOwner = handoff.transcript;
        handoff.transcript = undefined;
      }
      connectedOnce = false;
      focused = sessionId;
      if (interactive) {
        if (sessionId !== null) changeWriters(host?.sessionKey ?? sessionId, 1);
        if (previous !== null) changeWriters(host?.sessionKey ?? previous, -1);
      }
      if (sessionId !== null) open(sessionId);
    },
    stop,
  };
}
