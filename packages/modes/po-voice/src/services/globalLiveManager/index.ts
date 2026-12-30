import { parsePoApprovalPrompt, PO_APPROVAL_VOICE_EVENT } from '@agimon-ai/po-core/approval';
import { PO_CLIENT_METADATA_HEADER, poClientMetadataFrom } from '@agimon-ai/po-core/clientMetadata';
import {
  poHubMediaScopeKey,
  poHubMediaIdentity,
  type PoHubMediaRegistration,
  PO_SESSION_ATTENTION_EVENT,
  PO_SESSION_NOTIFICATION_EVENT,
  type PoSessionAttention,
  type PoSessionNotification,
} from '@agimon-ai/po-core/hubChannel';
import { isPoNotificationEntryData } from '@agimon-ai/po-core/notification';
import type { PoApiContext, PoApiHandler } from '@agimon-ai/po-core/packageApi';
import { parseRemoteSessionReference } from '@agimon-ai/po-network';
import { decideSessionFinished, SESSION_FINISHED_COOLDOWN_MS } from '@agimon-ai/po-notification';
import { createNarrationRequest } from '@agimon-ai/po-session/narration';
import { Context, Effect } from 'effect';

import { rethrowVoiceCause, voiceErrorFailure, VoiceRefusal } from '../../dataTypes/voiceBoundaryFailure';
import { VOICE_MEDIA_PROTOCOL_VERSION, VOICE_MEDIA_ROUTES } from '../../types/clientMedia';
import { REALTIME_ROUTES } from '../../types/realtime';
import { resolveVoiceDevice, type VoiceOwnershipDevice, type VoiceTransferEnvelope } from '../../types/voiceOwnership';
import { recordVoiceStage } from '../autonomousVoiceTelemetry';
import { boundedRealtimeJson, VoiceMediaBroker, voiceMediaRegistration } from '../clientMediaApi';
import { GlobalLiveCompanion, LIVE_TRANSFER_MS } from '../globalLiveCompanion';
import type {
  GlobalLiveAgentEndpoint,
  LiveProjection,
  LiveAgentRoute,
  GlobalLiveAgentHost,
  GlobalLiveHostVoice,
  GlobalLiveStatus,
  GlobalLiveNativeTransfer,
} from '../globalLiveCompanion/type';
import type { VoiceOwnershipCoordinator } from '../voiceOwnershipCoordinator';
import { isPairedVoiceTargetGranted } from '../voicePeerRelay';
import type { GlobalLiveManagerOptions, SessionNoticeState, VoiceNoticeTarget } from './type';

type Transport = Parameters<PoApiHandler['fetch']>[2];

function principalKey(media: PoHubMediaRegistration): string {
  return JSON.stringify([media.verifiedPrincipal, media.originHostId]);
}

function sameHub(a: PoHubMediaRegistration, b: PoHubMediaRegistration): boolean {
  return (
    a.hubConnectionId === b.hubConnectionId &&
    a.instanceId === b.instanceId &&
    a.logicalDeviceId === b.logicalDeviceId &&
    principalKey(a) === principalKey(b)
  );
}

const CHANNEL_IDLE_GRACE_MS = 60_000;
const runEmpty = Effect.runPromiseWith(Context.empty());
const runLive = <A, E>(effect: Effect.Effect<A, E>, options?: Parameters<typeof runEmpty>[1]) =>
  runEmpty(effect, options).catch(rethrowVoiceCause);
const io = <A>(operation: () => PromiseLike<A>) => Effect.tryPromise({ try: operation, catch: voiceErrorFailure });
const CHANNEL_CLEANUP_MS = 30_000;

const disabled: GlobalLiveStatus = {
  version: 1,
  state: 'disabled',
  activeSessionId: null,
  muted: false,
  media: { client: false, realtime: false },
};

/** One host owns endpoint callbacks; each device owns everything that can produce speech. */
export class GlobalLiveManager implements GlobalLiveHostVoice {
  private readonly retiringRealtimeReports = new Map<
    string,
    NonNullable<ReturnType<VoiceMediaBroker['retiringRealtimeReport']>>
  >();
  private readonly channels = new Map<
    string,
    {
      catalog?: { fingerprint: string; revision: string };
      broker: VoiceMediaBroker;
      companion: GlobalLiveCompanion;
      detach: Map<string, () => void>;
      idleSince?: number;
    }
  >();
  private readonly agents = new Map<
    string,
    { endpoint: GlobalLiveAgentEndpoint; proxies: Map<string, GlobalLiveAgentEndpoint> }
  >();
  private readonly dailyMedia = new Map<string, PoHubMediaRegistration>();
  private readonly coordinators = new Map<string, VoiceOwnershipCoordinator>();
  private readonly reservations = new Map<string, Map<string, object>>();
  private host: GlobalLiveAgentHost | undefined;
  private closed = false;
  private retirement?: Promise<void>;

  public retire(): Promise<void> {
    if (this.retirement) return this.retirement;
    this.retirement = Promise.resolve().then(async () => {
      const pending = [...this.channels.values()].flatMap(({ broker, companion }) => {
        const report = broker.retiringRealtimeReport();
        if (report) this.retiringRealtimeReports.set(report.callGenerationId, report);
        return [companion.stop(), broker.retire()];
      });
      const results = await Promise.allSettled(pending);
      const failed = results.find((result) => result.status === 'rejected');
      if (failed) throw failed.reason;
    });
    return this.retirement;
  }
  private cleanup?: AbortController;
  private closing?: Promise<void>;
  #pendingCleanup?: Promise<void>;
  private readonly notices = new Map<string, SessionNoticeState>();
  private scheduleCleanup(): void {
    if (this.closed || this.cleanup || !this.channels.size) return;
    const lifetime = new AbortController();
    this.cleanup = lifetime;
    const sweep = Effect.gen({ self: this }, function* () {
      while (!this.closed && this.channels.size > 0) {
        yield* Effect.sleep(CHANNEL_CLEANUP_MS);
        for (const [deviceId, channel] of this.channels) {
          if (!channel.companion.idle || channel.broker.browserConnected || channel.broker.realtimeActive) {
            channel.idleSince = undefined;
            continue;
          }
          channel.idleSince ??= Date.now();
          if (Date.now() - channel.idleSince < CHANNEL_IDLE_GRACE_MS) continue;
          this.channels.delete(deviceId);
          for (const detach of channel.detach.values()) detach();
          for (const agent of this.agents.values()) agent.proxies.delete(deviceId);
          // Removed channels have no remaining owner. Await disposal even during shutdown.
          yield* io(() => channel.companion.close()).pipe(
            Effect.catch((error) =>
              Effect.sync(() =>
                this.options.companion.onNotice('Idle Voice channel disposal failed: ' + String(error)),
              ),
            ),
            Effect.uninterruptible,
          );
        }
      }
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          if (this.cleanup === lifetime) this.cleanup = undefined;
        }),
      ),
    );
    this.#pendingCleanup = runLive(sweep, { signal: lifetime.signal }).catch((error: unknown) => {
      if (!lifetime.signal.aborted) this.options.companion.onNotice(String(error));
    });
  }

  private constructor(private readonly options: GlobalLiveManagerOptions) {}

  public static create(options: GlobalLiveManagerOptions): Promise<GlobalLiveManager> {
    // Live binds to a work session now; a legacy device-to-conversation map is ignored, never parsed at startup.
    return Promise.resolve(new GlobalLiveManager(options));
  }

  private authorized(media: PoHubMediaRegistration, sessionId?: string) {
    const connection = this.host?.mediaConnection?.(media);
    if (connection?.connectionId !== media.hubConnectionId) return;
    if (sessionId && parseRemoteSessionReference(sessionId)) {
      const home = this.options.companion.homeDirectory;
      if (
        !home ||
        !this.options.companion.hostPath ||
        !isPairedVoiceTargetGranted(
          this.options.companion.hostPath,
          home,
          sessionId,
          this.options.companion.peerRuntime,
        )
      )
        return;
    } else if (sessionId && !connection.canInteract?.(sessionId)) return;
    if (poHubMediaIdentity(connection.humanActor, media.originHostId)?.verifiedPrincipal !== media.verifiedPrincipal)
      return;
    return connection;
  }

  private noticeTarget(deviceId: string, source: SessionNoticeState): VoiceNoticeTarget | undefined {
    if (
      this.closed ||
      source.scope.parentSessionId !== undefined ||
      source.scope.sessionContext?.parentSessionId !== undefined ||
      source.attention?.parentSessionId !== undefined ||
      source.scope.sessionId.startsWith('peer/')
    )
      return;
    const companion = this.channels.get(deviceId)?.companion;
    if (companion?.outputSuppressed) return;
    const status = companion?.status;
    const activationId = companion?.announcementActivation;
    const coordinator = this.coordinators.get(deviceId);
    const sessionId = activationId
      ? status?.activeSessionId
      : !status || status.state === 'disabled'
        ? coordinator?.activeSessionId()
        : undefined;
    if (!sessionId || sessionId === source.scope.sessionId || sessionId.startsWith('peer/')) return;
    const media = activationId ? this.channels.get(deviceId)?.broker.mediaRegistration : this.dailyMedia.get(deviceId);
    if (media) {
      if (!this.authorized(media, source.scope.sessionId) || !this.authorized(media, sessionId)) return;
    } else if (this.options.broker.requireRegistration !== false || this.host?.mediaConnection) return;
    const logicalDeviceId = media?.logicalDeviceId ?? deviceId;
    const scope = media && principalKey(media);
    const sourceOwner = this.options.sessionOwners.get(source.scope.sessionId, scope);
    if (
      sourceOwner &&
      (sourceOwner.deviceId !== logicalDeviceId || (media && sourceOwner.connectionId !== media.mediaConnectionId))
    )
      return;
    const owner = this.options.sessionOwners.get(sessionId, scope);
    if (owner?.deviceId !== logicalDeviceId || (media && owner.connectionId !== media.mediaConnectionId)) return;
    const endpoint = this.agents.get(sessionId)?.endpoint;
    const registration = coordinator?.registration(sessionId);
    if (!activationId && (!endpoint?.narrate || !registration?.active || registration.deviceId !== logicalDeviceId))
      return;
    return {
      deviceId,
      logicalDeviceId,
      registrationId: media?.registrationId,
      hubConnectionId: media?.hubConnectionId,
      sessionId,
      generation: owner.generation,
      activationId,
      ...(activationId ? {} : { endpoint, leaseId: registration?.leaseId }),
    };
  }

  private noticeTargets(source: SessionNoticeState): VoiceNoticeTarget[] {
    return [...new Set([...this.channels.keys(), ...this.coordinators.keys()])].flatMap((deviceId) => {
      const target = this.noticeTarget(deviceId, source);
      return target ? [target] : [];
    });
  }

  private currentTarget(source: SessionNoticeState, target: VoiceNoticeTarget): boolean {
    if (this.notices.get(source.scope.sessionId) !== source) return false;
    const current = this.noticeTarget(target.deviceId, source);
    return (
      current?.sessionId === target.sessionId &&
      current.registrationId === target.registrationId &&
      current.hubConnectionId === target.hubConnectionId &&
      current.generation === target.generation &&
      current.activationId === target.activationId &&
      current.endpoint === target.endpoint &&
      current.leaseId === target.leaseId
    );
  }

  private clearNotice(source: SessionNoticeState): void {
    for (const { target, controller } of source.pending.values()) {
      controller.abort();
      if (target.activationId === this.channels.get(target.deviceId)?.companion.announcementActivation)
        this.channels.get(target.deviceId)?.companion.announce(`notice:${source.scope.sessionId}`);
    }
    source.pending.clear();
  }

  private pruneNotices(): void {
    for (const source of this.notices.values()) {
      for (const [deviceId, pending] of source.pending) {
        if (this.currentTarget(source, pending.target)) continue;
        pending.controller.abort();
        this.channels.get(deviceId)?.companion.announce(`notice:${source.scope.sessionId}`);
        source.pending.delete(deviceId);
      }
    }
  }

  private sendNotice(source: SessionNoticeState, text: string, targets = this.noticeTargets(source)): void {
    this.clearNotice(source);
    const request = createNarrationRequest(text.replace(/([.!?])\.$/u, '$1'));
    if (!request) return;
    for (const target of targets) {
      if (!this.currentTarget(source, target)) continue;
      const controller = new AbortController();
      const pending = { target, controller };
      source.pending.set(target.deviceId, pending);
      // Defer until synchronous updates to the same dialog have settled.
      queueMicrotask(() => {
        if (controller.signal.aborted || !this.currentTarget(source, target)) return;
        if (target.activationId) {
          this.channels.get(target.deviceId)?.companion.announce(`notice:${source.scope.sessionId}`, request.text);
          return;
        }
        // The registration heartbeat can lag a media takeover. Recheck while playback is queued.
        const endpoint = target.endpoint;
        if (!endpoint?.narrate) return;
        const watch = Effect.gen({ self: this }, function* () {
          while (this.currentTarget(source, target)) yield* Effect.sleep(250);
          controller.abort();
        });
        const playback = io(() => endpoint.narrate!(request.text, target.logicalDeviceId, controller.signal)).pipe(
          Effect.raceFirst(watch),
          Effect.ensuring(
            Effect.sync(() => {
              if (source.pending.get(target.deviceId) === pending) source.pending.delete(target.deviceId);
            }),
          ),
        );
        void runLive(playback, { signal: controller.signal }).catch((error: unknown) => {
          if (!controller.signal.aborted) this.options.companion.onNotice(`Voice notice failed: ${String(error)}`);
        });
      });
    }
  }

  private inputNotice(source: SessionNoticeState): void {
    const dialog = source.attention?.dialog;
    const approval = source.approval ?? dialog?.approval;
    const inputId = approval?.id ?? dialog?.id;
    if (source.inputId === inputId) return;
    source.inputId = inputId;
    this.clearNotice(source);
    if (!inputId) return;
    source.completion?.abort();
    const title = approval ? 'approval in the app' : dialog!.title.slice(0, 200);
    this.sendNotice(
      source,
      `${(source.attention?.name || source.scope.name || source.scope.sessionId).slice(0, 200)} needs your input: ${title}.`,
    );
  }

  private finishLater(source: SessionNoticeState, targets: VoiceNoticeTarget[], delayMs: number): void {
    const run = source.run;
    source.completion?.abort();
    const completion = new AbortController();
    source.completion = completion;
    const current = () =>
      this.notices.get(source.scope.sessionId) === source &&
      source.run === run &&
      source.attention?.phase === 'idle' &&
      // The idle check's waiting verdict arrives after settling; the attention notice speaks for it.
      !source.attention.awaitingInput &&
      !source.inputId;
    const check = Effect.gen({ self: this }, function* () {
      while (current()) {
        yield* Effect.sleep(delayMs);
        if (!current() || !targets.some((target) => this.currentTarget(source, target))) return;
        const service = this.host?.sessionService;
        const state = service?.readExecutionState
          ? yield* io(() => service.readExecutionState!(source.scope.sessionId))
          : undefined;
        if (!current()) return;
        const decision = decideSessionFinished(state, source.holdingSince, Date.now());
        if (decision.action === 'finished')
          this.sendNotice(
            source,
            `${(source.attention?.name || source.scope.name || source.scope.sessionId).slice(0, 200)} finished.`,
            targets,
          );
        else if (decision.action === 'hold' || decision.action === 'recheck') {
          if (decision.action === 'hold') source.holdingSince = decision.holdingSince;
          delayMs = decision.delayMs;
          continue;
        } else if (decision.action === 'unavailable')
          return yield* Effect.fail(new VoiceRefusal({ message: 'Execution state unavailable' }));
        return;
      }
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          if (source.completion === completion) source.completion = undefined;
        }),
      ),
    );
    void runLive(check, { signal: completion.signal }).catch(() => {
      if (!completion.signal.aborted && current() && !source.warned) {
        source.warned = true;
        this.options.companion.onNotice('Voice completion check unavailable.');
      }
    });
  }

  private watchNotices(scope: SessionNoticeState['scope']): void {
    const host = this.host;
    if (!host || this.notices.has(scope.sessionId)) return;
    const source: SessionNoticeState = {
      scope,
      stop() {},
      running: false,
      run: 0,
      entries: new Set(),
      pending: new Map(),
    };
    this.notices.set(scope.sessionId, source);
    let seeding = true;
    const stopAttention = host.directEvents.subscribe(
      PO_SESSION_ATTENTION_EVENT,
      scope.sessionId,
      (payload) => {
        const next = payload as PoSessionAttention | undefined;
        if (
          !next ||
          !['idle', 'turn', 'retry', 'compaction'].includes(next.phase) ||
          typeof next.awaitingInput !== 'boolean' ||
          (next.name !== undefined && typeof next.name !== 'string') ||
          (next.parentSessionId !== undefined && typeof next.parentSessionId !== 'string') ||
          (next.dialog !== undefined &&
            (!next.dialog || typeof next.dialog.id !== 'string' || typeof next.dialog.title !== 'string'))
        )
          return;
        source.attention = next;
        if (seeding) {
          source.running = next.phase !== 'idle';
          source.inputId = next.dialog?.approval?.id ?? next.dialog?.id;
          return;
        }
        if (next.phase !== 'idle' && !source.running) {
          source.running = true;
          source.run += 1;
          source.holdingSince = undefined;
          source.entries.clear();
          source.completion?.abort();
          this.clearNotice(source);
        }
        this.inputNotice(source);
        if (next.phase === 'idle' && source.running) {
          source.running = false;
          if (!source.inputId) this.finishLater(source, this.noticeTargets(source), SESSION_FINISHED_COOLDOWN_MS);
        }
      },
      { replayLatest: true },
    );
    const stopApproval = host.directEvents.subscribe(
      PO_APPROVAL_VOICE_EVENT,
      scope.sessionId,
      (payload) => {
        source.approval = parsePoApprovalPrompt(payload);
        if (seeding) source.inputId = source.approval?.id ?? source.inputId;
        else this.inputNotice(source);
      },
      { replayLatest: true },
    );
    seeding = false;
    const stopEntries = host.directEvents.subscribe(PO_SESSION_NOTIFICATION_EVENT, scope.sessionId, (payload) => {
      const entry = payload as PoSessionNotification | undefined;
      if (
        !entry ||
        typeof entry.entryId !== 'string' ||
        !entry.entryId ||
        !isPoNotificationEntryData(entry.data) ||
        !entry.data.attention ||
        source.entries.has(entry.entryId)
      )
        return;
      source.entries.add(entry.entryId);
      if (source.entries.size > 256) source.entries.delete(source.entries.values().next().value!);
      const targets = this.noticeTargets(source);
      const run = source.run;
      queueMicrotask(() => {
        if (this.notices.get(scope.sessionId) !== source || source.run !== run) return;
        const approval = source.approval ?? source.attention?.dialog?.approval;
        // The approval prompt already speaks this ask; match by id because the notice text may be translated.
        if (approval && entry.data.ref?.kind === 'approval' && entry.data.ref.id === approval.id) return;
        this.sendNotice(
          source,
          `${(source.attention?.name || scope.name || scope.sessionId).slice(0, 200)} needs your input: ${(entry.data.title || entry.data.body).slice(0, 200)}.`,
          targets,
        );
      });
    });
    source.stop = () => {
      stopAttention();
      stopApproval();
      stopEntries();
    };
  }

  private removeNotices(sessionId: string): void {
    const source = this.notices.get(sessionId);
    if (!source) return;
    source.stop();
    source.completion?.abort();
    this.clearNotice(source);
    this.notices.delete(sessionId);
  }
  private async reserve(
    deviceId: string,
    sessionId: string,
    takeoverGeneration?: number,
    signal?: AbortSignal,
  ): Promise<void> {
    const owners = this.options.sessionOwners;
    if (owners.revocations.blocked(sessionId)) await owners.revocations.wait(sessionId);
    signal?.throwIfAborted();
    const broker = this.channels.get(deviceId)?.broker;
    const identity = broker?.owner;
    const media = broker?.mediaRegistration;
    if (media ? !this.authorized(media, sessionId) : this.options.broker.requireRegistration)
      throw new Error('deviceUnavailable');
    const scopeKey = media && principalKey(media);
    if (!identity) throw new Error('Connect this device media before reserving a work session.');
    const reservations = this.reservations.get(deviceId) ?? new Map<string, object>();
    const holder = reservations.get(sessionId) ?? {};
    const result = this.options.sessionOwners.claim(
      sessionId,
      { ...identity, scopeKey },
      holder,
      () => {
        if (reservations.get(sessionId) !== holder) return;
        this.channels.get(deviceId)?.companion.fenceWorkSession(sessionId);
        reservations.delete(sessionId);
        this.pruneNotices();
      },
      takeoverGeneration,
    );
    recordVoiceStage(this.options.companion.telemetry, 'globalLiveManager', {
      stage: 'device_lease',
      device_lease_outcome: result.ok ? 'claimed' : 'conflict',
    });
    if (!result.ok)
      throw Object.assign(new Error('This session has Voice on another device.'), { owner: result.owner });
    reservations.set(sessionId, holder);
    this.reservations.set(deviceId, reservations);
    if (owners.revocations.blocked(sessionId)) {
      await owners.revocations.wait(sessionId);
      if (
        signal?.aborted ||
        this.reservations.get(deviceId)?.get(sessionId) !== holder ||
        owners.get(sessionId, scopeKey)?.generation !== result.owner.generation ||
        this.closed ||
        (media && !this.authorized(media, sessionId)) ||
        this.channels.get(deviceId)?.broker.owner?.connectionId !== identity.connectionId
      ) {
        owners.release(sessionId, holder);
        throw new Error('Voice ownership changed during teardown.');
      }
    }
  }

  private release(deviceId: string): void {
    for (const [sessionId, holder] of this.reservations.get(deviceId) ?? [])
      this.options.sessionOwners.release(sessionId, holder);
    this.reservations.delete(deviceId);
  }

  #channel(deviceId: string) {
    const existing = this.channels.get(deviceId);
    if (existing) return existing;
    if (this.closed || this.retirement) throw new Error('Global Voice is closed.');
    let companion: GlobalLiveCompanion;
    const broker = new VoiceMediaBroker({
      ...this.options.broker,
      sessionId: `global-live:${deviceId}`,
      globalLive: {
        ready: () => companion?.mediaReady() ?? false,
        workSessionId: () => companion.workSessionId,
        replacing: () => companion.replacingMedia(),
      },
    });
    broker.setTelemetry(this.options.companion.telemetry);
    companion = new GlobalLiveCompanion({
      ...this.options.companion,
      broker,
      devices: (sessionId) => this.deviceCatalog(deviceId, sessionId),
      voiceAuthority: this.options.broker.requireRegistration
        ? (sessionId) => {
            const media = broker.mediaRegistration;
            const actor = media && this.authorized(media, sessionId)?.humanActor;
            if (!actor || !media) return;
            return {
              actor,
              recheck: (id) =>
                id === sessionId &&
                broker.mediaRegistration?.registrationId === media.registrationId &&
                broker.mediaRegistration.registrationGeneration === media.registrationGeneration &&
                sameHub(broker.mediaRegistration, media) &&
                !!this.authorized(media, id),
            };
          }
        : undefined,
      dailyWorkSession: (except) => this.coordinators.get(this.catalogKey(deviceId))?.activeSession(except),
      revocations: this.options.sessionOwners.revocations,
      associatedSessions: () => [...(this.reservations.get(deviceId)?.keys() ?? [])],
      reserveSession: (sessionId, takeoverGeneration, signal) =>
        this.reserve(deviceId, sessionId, takeoverGeneration, signal),
      releaseReservation: (sessionId) => {
        const reservations = this.reservations.get(deviceId);
        const holder = reservations?.get(sessionId);
        if (!holder) return;
        reservations?.delete(sessionId);
        this.options.sessionOwners.release(sessionId, holder);
      },
      releaseSession: () => this.release(deviceId),
    });
    const channel = { broker, companion, detach: new Map<string, () => void>() };
    this.channels.set(deviceId, channel);
    this.scheduleCleanup();
    companion.setCatalog(this.coordinators.get(deviceId));
    if (this.host) companion.bind(this.host);
    for (const sessionId of this.agents.keys()) this.attachChannel(deviceId, sessionId);
    return channel;
  }

  private attachChannel(deviceId: string, sessionId: string): void {
    const channel = this.channels.get(deviceId)!;
    const agent = this.agents.get(sessionId)!;
    let pending: { projection: LiveProjection; route: LiveAgentRoute } | undefined;
    const current = (): boolean =>
      this.channels.get(deviceId) === channel &&
      this.agents.get(sessionId) === agent &&
      agent.proxies.get(deviceId) === proxy;
    const proxy: GlobalLiveAgentEndpoint = {
      handle: (request, media) => agent.endpoint.handle(request, media),
      get desktop() {
        return agent.endpoint.desktop;
      },
      liveContext: (route) => {
        if (!current() || route.scope.sessionId !== sessionId || !channel.companion.ownsProjectionRoute(route))
          return undefined;
        const projection = agent.endpoint.liveContext?.(route);
        pending = projection ? { projection, route } : undefined;
        return projection;
      },
      liveContextSent: (projection) => {
        if (
          !current() ||
          !pending ||
          pending.projection !== projection ||
          !channel.companion.ownsProjectionRoute(pending.route)
        )
          return false;
        pending = undefined;
        return agent.endpoint.liveContextSent?.(projection) === true;
      },
      setLiveContext: (context) => agent.endpoint.setLiveContext?.(context),
      ...(agent.endpoint.planLive ? { planLive: (input, signal) => agent.endpoint.planLive!(input, signal) } : {}),
      holdFast: () => agent.endpoint.holdFast?.(),
      ...(agent.endpoint.hearing ? { hearing: (from, text) => agent.endpoint.hearing!(from, text) } : {}),
      ...(agent.endpoint.heard ? { heard: (text) => agent.endpoint.heard!(text) } : {}),
      ...(agent.endpoint.liveSpoke ? { liveSpoke: (text) => agent.endpoint.liveSpoke!(text) } : {}),
      ...(agent.endpoint.liveAsks ? { liveAsks: (text) => agent.endpoint.liveAsks!(text) } : {}),
      ...(agent.endpoint.liveRepeats ? { liveRepeats: () => agent.endpoint.liveRepeats!() } : {}),
      ...(agent.endpoint.speechBegan ? { speechBegan: () => agent.endpoint.speechBegan!() } : {}),
      ...(agent.endpoint.prepareLive ? { prepareLive: (input) => agent.endpoint.prepareLive!(input) } : {}),
      ...(agent.endpoint.scrollLive
        ? { scrollLive: (input, signal) => agent.endpoint.scrollLive!(input, signal) }
        : {}),
      ...(agent.endpoint.proposeLive
        ? { proposeLive: (input, signal) => agent.endpoint.proposeLive!(input, signal) }
        : {}),
      onResult: undefined,
    };
    agent.proxies.set(deviceId, proxy);
    channel.detach.set(sessionId, channel.companion.attach(sessionId, proxy));
  }

  public attach(sessionId: string, endpoint: GlobalLiveAgentEndpoint): () => void {
    const previous = this.agents.get(sessionId);
    if (previous) {
      for (const channel of this.channels.values()) channel.detach.get(sessionId)?.();
      previous.endpoint.onResult = undefined;
    }
    const agent = { endpoint, proxies: new Map<string, GlobalLiveAgentEndpoint>() };
    this.agents.set(sessionId, agent);
    endpoint.onResult = () => {
      if (this.agents.get(sessionId) === agent) for (const proxy of agent.proxies.values()) proxy.onResult?.();
    };
    for (const deviceId of this.channels.keys()) this.attachChannel(deviceId, sessionId);
    return () => {
      if (this.agents.get(sessionId) !== agent) return;
      for (const channel of this.channels.values()) {
        channel.detach.get(sessionId)?.();
        channel.detach.delete(sessionId);
      }
      endpoint.onResult = undefined;
      this.agents.delete(sessionId);
    };
  }

  public bind(host: GlobalLiveAgentHost): void {
    if (this.host && this.host !== host) this.unbind(this.host);
    this.host = host;
    for (const scope of host.sessions()) this.watchNotices(scope);
    for (const channel of this.channels.values()) channel.companion.bind(host);
  }
  public unbind(host: GlobalLiveAgentHost): void {
    if (this.host !== host) return;
    for (const sessionId of this.notices.keys()) this.removeNotices(sessionId);
    for (const channel of this.channels.values()) channel.companion.unbind(host);
    this.host = undefined;
  }
  public sessionAdded(scope: Parameters<GlobalLiveCompanion['sessionAdded']>[0]): void {
    this.watchNotices(scope);
    for (const channel of this.channels.values()) channel.companion.sessionAdded(scope);
  }
  public sessionRemoved(sessionId: string): void {
    this.removeNotices(sessionId);
    for (const channel of this.channels.values()) channel.companion.sessionRemoved(sessionId);
    for (const reservations of this.reservations.values()) {
      const holder = reservations.get(sessionId);
      if (holder) this.options.sessionOwners.release(sessionId, holder);
      reservations.delete(sessionId);
    }
  }
  public setCatalog(
    deviceId: string,
    coordinator: VoiceOwnershipCoordinator | undefined,
    media?: PoHubMediaRegistration,
  ): void {
    const registration = media ?? this.dailyMedia.get(deviceId);
    const globalKey = registration ? this.globalKey(registration) : deviceId;
    if (media) this.dailyMedia.set(deviceId, media);
    else this.dailyMedia.delete(deviceId);
    coordinator?.setTelemetry(this.options.companion.telemetry);
    if (coordinator) this.coordinators.set(deviceId, coordinator);
    else this.coordinators.delete(deviceId);
    if (globalKey)
      this.channels.get(globalKey)?.companion.setCatalog(this.coordinators.get(this.catalogKey(globalKey)));
    this.pruneNotices();
  }
  public async refreshSelectedCatalog(deviceId: string): Promise<void> {
    this.pruneNotices();
    const media = this.dailyMedia.get(deviceId);
    const key = media ? this.globalKey(media) : deviceId;
    if (key) await this.channels.get(key)?.companion.refreshSelectedCatalog();
  }
  public liveSessionId(deviceId: string): string | null {
    const media = this.dailyMedia.get(deviceId);
    const key = media ? this.globalKey(media) : deviceId;
    const status = key ? this.channels.get(key)?.companion.status : undefined;
    return status?.state === 'disabled' ? null : (status?.activeSessionId ?? null);
  }

  private deviceCatalog(key: string, source: string): VoiceOwnershipDevice[] {
    const owner = this.channels.get(key);
    const from = owner?.broker.mediaRegistration;
    if (!owner || !from || !this.authorized(from, source)) return [];
    const rows = [...this.channels.values()].flatMap(({ broker }) => {
      const media = broker.mediaRegistration;
      if (
        !media ||
        principalKey(media) !== principalKey(from) ||
        !broker.browserConnected ||
        !this.authorized(media, source)
      )
        return [];
      const { logicalDeviceId, registrationId, registrationGeneration } = media;
      return [
        {
          logicalDeviceId,
          registrationId,
          registrationGeneration,
          label: (broker.clientMetadata?.deviceName?.trim() || logicalDeviceId).slice(0, 80),
        },
      ];
    });
    const fingerprint = JSON.stringify(rows);
    if (owner.catalog?.fingerprint !== fingerprint) owner.catalog = { fingerprint, revision: crypto.randomUUID() };
    const deviceCatalogRevision = owner.catalog.revision;
    return rows.map((row) => ({ ...row, deviceCatalogRevision }));
  }

  private selectDevice(key: string, input: GlobalLiveNativeTransfer, target: string) {
    const source = this.channels.get(key)!;
    if (this.options.broker.requireRegistration) {
      const media = source.broker.mediaRegistration;
      if (!media || !this.authorized(media, input.sourceSessionId)) throw new Error('deviceUnavailable');
    }
    const selected = resolveVoiceDevice(this.deviceCatalog(key, input.sourceSessionId), input, input.catalogRevision);
    if (!selected) return;
    const from = source.broker.mediaRegistration;
    if (!from) throw new Error('deviceUnavailable');
    const destination = this.channels.get(
      poHubMediaScopeKey({
        ...from,
        logicalDeviceId: selected.logicalDeviceId,
        registrationId: selected.registrationId,
      }),
    );
    const media = destination?.broker.mediaRegistration;
    if (!destination || !media || !this.authorized(media, target)) throw new Error('deviceUnavailable');
    if (destination === source) return;
    const browser = { clientId: media.instanceId, connectionId: media.mediaConnectionId };
    const validate = () => {
      if (
        this.closed ||
        !this.authorized(from, input.sourceSessionId) ||
        !destination.companion.idle ||
        !destination.broker.ownsBrowser(browser) ||
        destination.broker.mediaRegistration?.registrationGeneration !== selected.registrationGeneration ||
        !this.authorized(media, target)
      )
        throw new Error('deviceUnavailable');
    };
    validate();
    return async () => {
      validate();
      const deadlineMs = Date.now() + LIVE_TRANSFER_MS;
      const transferId = crypto.randomUUID();
      const coordinators = new Set(
        [key, poHubMediaScopeKey(media)].map((id) => this.coordinators.get(this.catalogKey(id))),
      );
      const publish = (
        phase: VoiceTransferEnvelope['phase'],
        terminalOutcome: VoiceTransferEnvelope['terminalOutcome'] = null,
      ) => {
        for (const coordinator of coordinators)
          coordinator?.publishLiveTransfer({
            transferId,
            sourceSessionId: input.sourceSessionId,
            targetSessionId: target,
            targetDeviceId: selected.logicalDeviceId,
            mode: 'live',
            phase,
            heldCount: 0,
            heldBytes: 0,
            deadlineMs,
            terminalOutcome,
          });
      };
      publish('preparing');
      try {
        await runLive(io(() => source.companion.stop()).pipe(Effect.timeout(LIVE_TRANSFER_MS)));
        validate();
        if (Date.now() >= deadlineMs) throw new Error('Live transfer deadline expired.');
        publish('rebinding');
        const activated = await destination.companion.control(
          { action: 'activate', sessionId: target, browser },
          deadlineMs,
        );
        if (activated.activeSessionId !== target || activated.state === 'disabled')
          throw new Error('Live Voice destination activation was not confirmed.');
        publish('committed', 'committed');
      } catch (error) {
        publish('failed', Date.now() >= deadlineMs ? 'expired' : 'failed');
        throw error;
      }
    };
  }

  public nativeTransfer(
    input: GlobalLiveNativeTransfer,
    media: PoHubMediaRegistration,
    resolve: (deviceId: string, source: string, ordinal: number, revision: string) => string | undefined,
  ): { requested: true } {
    if (this.retirement) throw new Error('Voice is retiring.');
    const key = poHubMediaScopeKey(media);
    const owner = this.channels.get(key);
    const current = owner?.broker.mediaRegistration;
    if (
      !owner ||
      !current ||
      !sameHub(current, media) ||
      current.registrationGeneration !== media.registrationGeneration ||
      current.mediaConnectionId !== media.mediaConnectionId ||
      !this.authorized(media, input.sourceSessionId)
    )
      throw new Error('deviceUnavailable');
    return owner.companion.nativeTransfer(
      input,
      (source, ordinal, revision) => resolve(this.catalogKey(key), source, ordinal, revision),
      (target) => this.selectDevice(key, input, target),
    );
  }

  // Session and global mounts have distinct registrations on the same admitted hub connection.
  private globalKey(media: PoHubMediaRegistration): string | undefined {
    if (!this.authorized(media)) return;
    for (const [key, { broker }] of this.channels) {
      const current = broker.mediaRegistration;
      if (current && sameHub(current, media) && this.authorized(current)) return key;
    }
    return;
  }

  private catalogKey(key: string): string {
    const media = this.channels.get(key)?.broker.mediaRegistration;
    if (!media || this.coordinators.has(key)) return key;
    for (const [candidate, registration] of this.dailyMedia)
      if (sameHub(media, registration) && this.authorized(registration)) return candidate;
    return key;
  }

  public fetchMedia(request: Request, context: PoApiContext, transport?: Transport): Promise<Response> {
    return runLive(
      Effect.gen({ self: this }, function* () {
        const parsed = poClientMetadataFrom({ header: request.headers.get(PO_CLIENT_METADATA_HEADER) });
        if (parsed.status !== 'ok' || !parsed.metadata.instanceId)
          return Response.json({ error: 'Device-aware Voice metadata is required.' }, { status: 426 });
        const { instanceId } = parsed.metadata;
        let media = voiceMediaRegistration(request, transport);
        if (this.options.broker.requireRegistration && !media)
          return Response.json({ error: 'deviceUnavailable' }, { status: 403 });
        let deviceId = media ? poHubMediaScopeKey(media) : parsed.metadata.deviceId;
        const url = new URL(request.url);
        if (
          request.method === 'POST' &&
          media &&
          url.pathname === REALTIME_ROUTES.clientState &&
          this.retiringRealtimeReports.size
        ) {
          const body = yield* io(() => boundedRealtimeJson(request.clone()));
          const report =
            typeof body?.callGenerationId === 'string'
              ? this.retiringRealtimeReports.get(body.callGenerationId)
              : undefined;
          if (report && sameHub(report.provenance, media)) {
            const response = yield* io(() => report.confirm(body));
            if (
              response.ok &&
              body?.state &&
              typeof body.state === 'object' &&
              'peerClosed' in body.state &&
              body.state.peerClosed === true
            )
              this.retiringRealtimeReports.delete(report.callGenerationId);
            return response;
          }
        }
        if (this.retirement) return new Response(null, { status: 503 });
        const fresh =
          media &&
          url.pathname === VOICE_MEDIA_ROUTES.clientConnect &&
          url.searchParams.get('refreshCapabilities') !== 'true';
        let channel = this.channels.get(deviceId);
        if (!channel || fresh) {
          if (request.method !== 'POST' || new URL(request.url).pathname !== VOICE_MEDIA_ROUTES.clientConnect)
            return Response.json({ error: 'No Voice channel for this device.' }, { status: 409 });
          const body = (yield* io(() => request.clone().json()).pipe(Effect.catch(() => Effect.undefined))) as
            | Record<string, unknown>
            | undefined;
          const caps = body?.capabilities as Record<string, unknown> | undefined;
          if (
            !body ||
            body.version !== VOICE_MEDIA_PROTOCOL_VERSION ||
            body.mediaConnectionId !== undefined ||
            body.clientId !== instanceId ||
            typeof body.connectionId !== 'string' ||
            !body.connectionId.trim() ||
            body.connectionId.length > 200 ||
            !['browser', 'native'].includes(String(body.clientKind)) ||
            !['local', 'remote'].includes(String(body.controlLocation)) ||
            (body.acceptStandby !== undefined && typeof body.acceptStandby !== 'boolean') ||
            (body.claimForActivation !== undefined && typeof body.claimForActivation !== 'boolean') ||
            (body.takeoverGeneration !== undefined &&
              (!Number.isSafeInteger(body.takeoverGeneration) || Number(body.takeoverGeneration) < 0)) ||
            !caps ||
            ['capture', 'playback', 'captureActivity', 'autonomousOrchestration'].some(
              (key) => typeof caps[key] !== 'boolean',
            ) ||
            ['realtime', 'playbackDucking', 'terminalDeviceRelease', 'outputSuppression'].some(
              (key) => caps[key] !== undefined && typeof caps[key] !== 'boolean',
            )
          )
            return Response.json({ error: 'Invalid voice media client declaration.' }, { status: 400 });
          if (!context.clientDevices)
            return Response.json({ error: 'The client device registry is unavailable.' }, { status: 503 });
          const devices = context.clientDevices;
          yield* io(() => devices.observe(parsed.metadata));
          if (fresh && media) {
            // Rotate exactly once, before assigning the broker to its registration partition.
            const resolve = transport?.resolveMediaRegistration;
            const previous = media;
            if (resolve?.(parsed.metadata)?.registrationId !== previous.registrationId)
              return Response.json({ error: 'deviceUnavailable' }, { status: 403 });
            const report = channel?.broker.retiringRealtimeReport();
            if (report && sameHub(report.provenance, previous)) {
              this.retiringRealtimeReports.set(report.callGenerationId, report);
              if (this.retiringRealtimeReports.size > 64)
                this.retiringRealtimeReports.delete(this.retiringRealtimeReports.keys().next().value!);
            }
            media = resolve(parsed.metadata, true);
            if (!media || !sameHub(media, previous)) {
              if (report) this.retiringRealtimeReports.delete(report.callGenerationId);
              return Response.json({ error: 'deviceUnavailable' }, { status: 403 });
            }
            deviceId = poHubMediaScopeKey(media);
            const issued = media;
            transport = {
              resolveMediaRegistration: (client) => {
                const current = resolve(client);
                return current?.registrationId === issued.registrationId ? current : undefined;
              },
            };
            if (channel && previous.registrationId !== issued.registrationId)
              yield* io(() => channel!.companion.stop());
          }
          if (media && voiceMediaRegistration(request, transport)?.registrationId !== media.registrationId)
            return Response.json({ error: 'deviceUnavailable' }, { status: 403 });
          channel = this.#channel(deviceId);
        }
        const response = yield* io(async () => channel!.broker.fetch(request, undefined, transport));
        if (response.ok && new URL(request.url).pathname === VOICE_MEDIA_ROUTES.clientConnect) {
          if (fresh) channel.companion.setCatalog(this.coordinators.get(this.catalogKey(deviceId)));
          if (media)
            for (const other of this.channels.values()) {
              const registration = other.broker.mediaRegistration;
              if (registration && principalKey(registration) === principalKey(media))
                yield* io(() => other.companion.refreshSelectedCatalog());
            }
          for (const sessionId of this.reservations.get(deviceId)?.keys() ?? [])
            yield* io(() => this.reserve(deviceId, sessionId));
        }
        return response;
      }),
    );
  }

  public fetchVoice(request: Request, transport?: Transport): Promise<Response> {
    if (this.retirement) return Promise.resolve(new Response(null, { status: 503 }));
    return runLive(
      Effect.gen({ self: this }, function* () {
        const parsed = poClientMetadataFrom({ header: request.headers.get(PO_CLIENT_METADATA_HEADER) });
        if (parsed.status !== 'ok' || !parsed.metadata.instanceId)
          return Response.json({ error: 'Device-aware Voice metadata is required.' }, { status: 426 });
        const media = voiceMediaRegistration(request, transport);
        if (this.options.broker.requireRegistration && !media)
          return Response.json({ error: 'deviceUnavailable' }, { status: 403 });
        const key = media ? this.globalKey(media) : parsed.metadata.deviceId;
        const channel = key ? this.channels.get(key) : undefined;
        const active = channel?.companion.status.activeSessionId ?? undefined;
        const current = channel?.broker.mediaRegistration;
        if (media && (!this.authorized(media, active) || (active && (!current || !this.authorized(current, active)))))
          return Response.json({ error: 'deviceUnavailable' }, { status: 403 });
        const path = new URL(request.url).pathname;
        if (!channel) {
          if (path === '/live/status' && request.method === 'GET') {
            const check = this.options.companion.signedIn;
            const signedIn = check ? yield* io(() => check()).pipe(Effect.catch(() => Effect.undefined)) : undefined;
            return Response.json(
              { ...disabled, ...(signedIn === undefined ? {} : { signedIn }) },
              { headers: { 'Cache-Control': 'no-store' } },
            );
          }
          return Response.json({ error: 'Connect this device media before controlling Live Voice.' }, { status: 409 });
        }
        // A session registration can rotate independently while the body or status is awaited.
        const valid = () =>
          !media ||
          (this.globalKey(media) === key &&
            this.authorized(media, channel.companion.status.activeSessionId ?? undefined) !== undefined);
        // Only the session handler supplies this capability, never HTTP headers or body fields.
        const output = (transport as { voiceOutput?: { sessionId: string; silent?: boolean } } | undefined)
          ?.voiceOutput;
        if (output) {
          const currentOwner = () =>
            !!media &&
            !!current &&
            valid() &&
            active === output.sessionId &&
            channel.companion.status.activeSessionId === active &&
            channel.broker.mediaRegistration === current &&
            media.hubConnectionId === current.hubConnectionId &&
            media.instanceId === current.instanceId;
          if (!currentOwner()) return Response.json({ error: 'deviceUnavailable' }, { status: 403 });
          if (output.silent !== undefined) {
            yield* io(() => channel.companion.setOutputSuppressed(output.silent!));
            this.pruneNotices();
            if (!currentOwner()) return Response.json({ error: 'deviceUnavailable' }, { status: 403 });
          }
          return Response.json(
            { ...channel.companion.status, outputSuppressed: channel.companion.outputSuppressed },
            { headers: { 'Cache-Control': 'no-store' } },
          );
        }
        const bound: Transport = media
          ? { resolveMediaRegistration: () => (valid() ? current : undefined) }
          : undefined;
        const response = yield* io(async () =>
          channel.companion.api.start({} as PoApiContext).fetch(request, undefined, bound),
        );
        this.pruneNotices();
        if (!valid()) return Response.json({ error: 'deviceUnavailable' }, { status: 403 });
        if (response.status !== 409) return response;
        const conflict = (yield* io(() => response.clone().json()).pipe(Effect.catch(() => Effect.undefined))) as
          | { code?: string; owner?: { deviceId: string } }
          | undefined;
        if (conflict?.code !== 'VOICE_OWNERSHIP_CONFLICT' || !conflict.owner) return response;
        const resolve = this.options.broker.resolveDeviceName;
        const deviceId = conflict.owner.deviceId;
        const deviceName = (resolve ? yield* io(() => resolve(deviceId)) : undefined) ?? 'another device';
        return Response.json({ ...conflict, owner: { ...conflict.owner, deviceName } }, { status: 409 });
      }),
    );
  }
  public close(): Promise<void> {
    if (this.closing) return this.closing;
    this.closed = true;
    this.retiringRealtimeReports.clear();
    this.cleanup?.abort();
    for (const sessionId of this.notices.keys()) this.removeNotices(sessionId);
    this.closing = runLive(
      Effect.gen({ self: this }, function* () {
        const results = yield* Effect.forEach(
          [...this.channels.values()],
          (channel) => io(() => channel.companion.close()).pipe(Effect.exit),
          { concurrency: 'unbounded' },
        );
        if (this.#pendingCleanup) yield* io(() => this.#pendingCleanup!);
        for (const agent of this.agents.values()) agent.endpoint.onResult = undefined;
        this.channels.clear();
        this.agents.clear();
        this.reservations.clear();
        this.host = undefined;
        for (const result of results) if (result._tag === 'Failure') return yield* Effect.failCause(result.cause);
      }),
    );
    return this.closing;
  }
}
