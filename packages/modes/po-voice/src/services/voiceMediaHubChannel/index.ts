import { isPoClientToken } from '@agimon-ai/po-core/clientMetadata';
import {
  poHubMediaScopeKey,
  type PoHubMediaRegistration,
  type PoHubChannel,
  type PoHubChannelSource,
  type PoHubSessionScope,
} from '@agimon-ai/po-core/hubChannel';
import type { HostMediaReleaseStore } from '@agimon-ai/po-core/serverPlugin';
import { parseRemoteSessionReference } from '@agimon-ai/po-network';
import { type Path, Context, Effect, Result } from 'effect';

import { OwnershipChannelError } from '../../dataTypes/voiceServiceErrors';
import { VoiceOwnershipCoordinator } from '../../services/voiceOwnershipCoordinator';
import {
  createVoicePeerRelayState,
  type VoicePeerRelayState,
  discoverPairedVoiceRound,
  checkColdPairedVoiceTarget,
  warmPairedVoiceTarget,
  pairedVoiceMediaAuthorized,
  registerVoicePeerOwnership,
  sendPairedVoiceOwnershipCommand,
} from '../../services/voicePeerRelay';
import { VOICE_MEDIA_API_BASE_PATH, VOICE_MEDIA_WAKE_TYPE, type VoiceMediaWake } from '../../types/clientMedia';
import { parseVoiceMediaWakePayload } from '../../types/voiceMediaWake';
import {
  VOICE_OWNERSHIP_COMMAND_TIMEOUT_MS,
  VOICE_OWNERSHIP_FRAME_TYPE,
  VOICE_OWNERSHIP_LEASE_MS,
  VOICE_OWNERSHIP_HEARTBEAT_MS,
  VOICE_OWNERSHIP_ROUTES,
  parseVoiceOwnershipAcknowledgement,
  parseVoiceOwnershipSessionSnapshot,
  type BrowserVoiceOwnershipPayload,
  type VoiceOwnershipCommand,
  type VoiceOwnershipSessionSnapshot,
} from '../../types/voiceOwnership';

export { createVoiceReceiptChannel } from './receipt';

const REMOTE_DISCOVERY_REFRESH_MS = 15_000;
const REMOTE_DISCOVERY_MIN_INTERVAL_MS = 10_000;
const MAX_HANDLED_REQUESTS = 512;
const CATALOG_RETRY_BASE_MS = 1_000;
const CATALOG_RETRY_MAX_MS = 30_000;
const SESSION_READY_ATTEMPTS = 5;
const SESSION_READY_RETRY_MS = 200;
function io<A>(read: () => Promise<A>) {
  return Effect.tryPromise({
    try: read,
    catch: (error) => new OwnershipChannelError({ message: error instanceof Error ? error.message : String(error) }),
  });
}

const errorBody = Effect.fnUntraced(function* (response: Response) {
  const body = response.body;
  if (!body) return '';
  const reader = yield* Effect.acquireRelease(
    Effect.sync(() => body.getReader()),
    (reader) =>
      Effect.sync(() => {
        // A failed peer can leave cancel pending. Release the lock without waiting on it.
        void reader.cancel().catch(() => undefined);
        reader.releaseLock();
      }),
  );
  const decoder = new TextDecoder();
  let prefix = '';
  let bytes = 0;
  while (bytes < 1_200 && prefix.length < 300) {
    const chunkResult = yield* Effect.result(io(() => reader.read()));
    if (Result.isFailure(chunkResult)) break;
    const { value, done } = chunkResult.success;
    if (done) break;
    const chunk = value.subarray(0, 1_200 - bytes);
    bytes += chunk.byteLength;
    prefix += decoder.decode(chunk, { stream: true });
  }

  return (
    prefix
      // Control characters from remote bodies must not reach terminal notices.
      // oxlint-disable-next-line no-control-regex
      .replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 300)
  );
}, Effect.scoped);

/** Strip broker-only routing proof before wire parsing or projection. */
function directPayload(value: unknown) {
  const { mediaRegistration, ...payload } = (value ?? {}) as { mediaRegistration?: PoHubMediaRegistration };
  return { mediaRegistration, payload };
}

/** Publishes session-owned media wakeups through the host's direct event bus. */
export function createVoiceMediaWakeChannel(): PoHubChannel {
  return {
    frameType: VOICE_MEDIA_WAKE_TYPE,
    start(host) {
      const latest = new Map<string, { wake: VoiceMediaWake; registration: PoHubMediaRegistration }>();
      const subscriptions = new Map<string, () => void>();
      return {
        payloadFor(scope, connection) {
          const entry = latest.get(scope.sessionId);
          if (
            !entry ||
            connection?.connectionId !== entry.registration.hubConnectionId ||
            connection.mediaRegistration?.registrationId !== entry.registration.registrationId ||
            !host.mediaConnection?.(entry.registration)?.canInteract?.(scope.sessionId)
          )
            return undefined;
          return entry.wake;
        },
        sessionAdded(scope) {
          subscriptions.get(scope.sessionId)?.();
          const unsubscribe = host.directEvents.subscribe(
            VOICE_MEDIA_WAKE_TYPE,
            scope.sessionId,
            (value) => {
              const { mediaRegistration: registration, payload } = directPayload(value);
              const wake = parseVoiceMediaWakePayload(payload);
              if (!wake) return;
              const { sessionId } = scope;
              if (!registration) {
                latest.delete(sessionId);
                return;
              }
              if (
                wake.deviceId !== registration.logicalDeviceId ||
                !host.mediaConnection?.(registration)?.canInteract?.(sessionId)
              )
                return;
              const current = latest.get(sessionId);
              if (
                current?.registration.registrationId === registration.registrationId &&
                current.wake.eventEpoch === wake.eventEpoch &&
                wake.sequence <= current.wake.sequence
              )
                return;
              latest.set(sessionId, { wake, registration });
              host.publishToConnection?.(registration.hubConnectionId, sessionId, wake, registration);
            },
            { replayLatest: true },
          );
          subscriptions.set(scope.sessionId, unsubscribe);
        },
        sessionRemoved(sessionId) {
          subscriptions.get(sessionId)?.();
          subscriptions.delete(sessionId);
          latest.delete(sessionId);
        },
        close() {
          for (const unsubscribe of subscriptions.values()) unsubscribe();
          subscriptions.clear();
          latest.clear();
        },
      } satisfies PoHubChannelSource;
    },
  };
}

/** Coordinates browser voice ownership from session lifecycle events. */
export function createVoiceOwnershipChannel(
  hostPath: Path.Path,
  onStart?: (coordinator: VoiceOwnershipCoordinator, scopeKey: string, registration: PoHubMediaRegistration) => void,
  onClose?: (scopeKey: string, registration: PoHubMediaRegistration) => void,
  onCatalogChange?: (
    coordinator: VoiceOwnershipCoordinator,
    scopeKey: string,
    registration: PoHubMediaRegistration,
  ) => void,
  liveSessionId?: (scopeKey: string, registration: PoHubMediaRegistration) => string | null,
  relayState?: VoicePeerRelayState,
  mediaRelease?: HostMediaReleaseStore,
): PoHubChannel {
  return {
    frameType: VOICE_OWNERSHIP_FRAME_TYPE,
    lifecycle: 'hub',
    start(host) {
      const relay = relayState ?? createVoicePeerRelayState(hostPath);
      const scopes = new Map<string, PoHubSessionScope>();
      const subscriptions = new Map<string, () => void>();
      // Deduplicate the runtime request across browser replacements, never its authority or reply.
      const activations = new Map<string, Set<string>>();
      const handledRequests = new Map<string, Set<string>>();
      const localRegistrations = new Map<string, NonNullable<VoiceOwnershipSessionSnapshot['registration']>>();
      const sessionMedia = new Map<string, PoHubMediaRegistration>();
      const endpoints = new Map<string, PoHubMediaRegistration>();
      const matches = (a: PoHubMediaRegistration, b: PoHubMediaRegistration) =>
        a.verifiedPrincipal === b.verifiedPrincipal && a.originHostId === b.originHostId;
      const authorized = (media: PoHubMediaRegistration, id: string) => {
        const connection = host.mediaConnection?.(media);
        return connection?.connectionId === media.hubConnectionId && connection.canInteract?.(id) === true;
      };
      const pairedRegistration = (id: string, expected: PoHubMediaRegistration) => {
        const actual = sessionMedia.get(id);
        if (
          closed ||
          !actual ||
          !matches(actual, expected) ||
          actual.hubConnectionId !== expected.hubConnectionId ||
          actual.logicalDeviceId !== expected.logicalDeviceId ||
          actual.instanceId !== expected.instanceId ||
          actual.registrationId !== expected.registrationId ||
          actual.registrationGeneration !== expected.registrationGeneration ||
          actual.mediaConnectionId !== expected.mediaConnectionId ||
          (localLastSeen.get(id) ?? 0) < Date.now() - VOICE_OWNERSHIP_LEASE_MS ||
          !pairedVoiceMediaAuthorized(relay, id, actual)
        )
          return undefined;
        return localRegistrations.get(id);
      };
      const localLastSeen = new Map<string, number>();
      // Discovery runs while the source still holds this device's lease, so only the target's own
      // unfinished release hides it. The handoff rechecks the whole device once the source stops.
      const unreleased = (id: string) => mediaRelease?.blocked({ sessionId: id }) ?? false;
      const idleTarget = (media: PoHubMediaRegistration, id: string) => {
        const registration = localRegistrations.get(id);
        return (
          !closed &&
          !sessionMedia.has(id) &&
          !!registration?.eligible &&
          !registration.active &&
          registration.deviceId === undefined &&
          scopes.has(id) &&
          !id.includes('/') &&
          (localLastSeen.get(id) ?? 0) >= Date.now() - VOICE_OWNERSHIP_LEASE_MS &&
          authorized(media, id) &&
          relay.sessionOwners.available(id) &&
          !unreleased(id)
        );
      };
      const remoteSessions = new Map<string, Set<string>>();
      const coordinators = new Map<string, VoiceOwnershipCoordinator>();
      // Per-session delivery state, so one failing participant neither blocks nor re-floods the rest.
      type Delivery = {
        scope: PoHubSessionScope;
        deviceId: string;
        leaseId: string;
        revision?: string;
        failures: number;
        retryAt: number;
        notice?: string;
      };
      const deliveries = new Map<string, Delivery>();
      const liveRevisions = new Map<string, string>();
      const catalogRunning = new Set<string>();
      const catalogDirty = new Set<string>();
      let running = false;
      let dirty = false;
      let closed = false;
      const lifetime = new AbortController();
      const run = Effect.runPromiseWith(Context.empty());
      const launch = (task: Effect.Effect<void, Error>) => {
        void run(task, { signal: lifetime.signal }).catch((error: unknown) => {
          if (!closed)
            host.onNotice(
              'voice ownership catalog update failed (' +
                (error instanceof Error ? error.message : String(error)) +
                ')',
            );
        });
      };
      let refreshing = false;

      const publishSelection = (media: PoHubMediaRegistration, payload: BrowserVoiceOwnershipPayload): void => {
        if (!closed)
          for (const { sessionId } of scopes.values()) {
            if (authorized(media, sessionId))
              host.publishToConnection?.(media.hubConnectionId, sessionId, payload, media);
          }
      };

      const deliver = Effect.fnUntraced(function* (
        sessionId: string,
        command: VoiceOwnershipCommand,
        source?: PoHubMediaRegistration,
      ) {
        if (closed)
          return yield* Effect.fail(new OwnershipChannelError({ message: 'Voice ownership channel is closed.' }));
        const scope = scopes.get(sessionId);
        if (scope === undefined)
          return yield* Effect.fail(
            new OwnershipChannelError({ message: `Voice session ${sessionId} is unavailable.` }),
          );
        const media = sessionMedia.get(sessionId);
        const current = () =>
          (media
            ? sessionMedia.get(sessionId)?.registrationId === media.registrationId &&
              sessionMedia.get(sessionId)?.registrationGeneration === media.registrationGeneration &&
              (authorized(media, sessionId) || !!pairedRegistration(sessionId, media))
            : !!source &&
              (command.action === 'prepare' || command.action === 'fence') &&
              !!command.handoffId &&
              idleTarget(source, sessionId) &&
              command.leaseId === localRegistrations.get(sessionId)?.leaseId &&
              command.revision === localRegistrations.get(sessionId)?.revision) &&
          scopes.get(sessionId) === scope &&
          !closed;
        const signal = yield* Effect.abortSignal;
        for (let attempt = 1; ; attempt++) {
          if (!current()) return yield* Effect.fail(new OwnershipChannelError({ message: 'Voice session is closed.' }));
          const response = yield* io(() =>
            host.requestSessionApi(scope, {
              basePath: VOICE_MEDIA_API_BASE_PATH,
              path: VOICE_OWNERSHIP_ROUTES.command,
              method: 'POST',
              body: JSON.stringify(command),
              signal,
            }),
          );
          if (!current())
            return yield* Effect.fail(new OwnershipChannelError({ message: 'Voice ownership channel is closed.' }));
          if (!response.ok) {
            const detail = yield* errorBody(response);
            // Only this core guard guarantees no dispatch, so even activation is safe to retry.
            if (
              response.status === 503 &&
              detail === '{"error":"Session selection is not ready."}' &&
              attempt < SESSION_READY_ATTEMPTS
            ) {
              yield* Effect.sleep(SESSION_READY_RETRY_MS);
              continue;
            }
            return yield* Effect.fail(
              new OwnershipChannelError({
                message: `Voice ownership command failed with HTTP ${response.status}.${detail ? ` ${detail}` : ''}`,
              }),
            );
          }
          const acknowledgement = parseVoiceOwnershipAcknowledgement(yield* io(() => response.json()));
          if (!current())
            return yield* Effect.fail(new OwnershipChannelError({ message: 'Voice ownership channel is closed.' }));
          if (acknowledgement === undefined)
            return yield* Effect.fail(
              new OwnershipChannelError({ message: `Voice ownership command failed with HTTP ${response.status}.` }),
            );
          return acknowledgement;
        }
      }, Effect.scoped);
      const sendCommand = (
        sessionId: string,
        command: VoiceOwnershipCommand,
        principal?: string,
        media?: PoHubMediaRegistration,
      ) =>
        run(
          // Paired commands already have a relay-owned deadline. Do not time out a
          // remote activation early and leave its eventual acknowledgement unseen.
          parseRemoteSessionReference(sessionId) !== undefined
            ? io(() => {
                if (closed) throw new OwnershipChannelError({ message: 'Voice ownership channel is closed.' });
                return sendPairedVoiceOwnershipCommand(relay, sessionId, command, principal, media);
              })
            : deliver(sessionId, command, media).pipe(
                Effect.timeoutOrElse({
                  duration: Math.max(
                    0,
                    Math.min(
                      VOICE_OWNERSHIP_COMMAND_TIMEOUT_MS,
                      (command.transactionDeadlineMono ?? Infinity) - performance.now(),
                    ),
                  ),
                  orElse: () =>
                    Effect.fail(new OwnershipChannelError({ message: 'Voice ownership command timed out.' })),
                }),
              ),
          { signal: lifetime.signal },
        );

      const update = (key: string, coordinator: VoiceOwnershipCoordinator, id: string) => {
        const media = endpoints.get(key);
        const bound = sessionMedia.get(id);
        const registration = localRegistrations.get(id);
        if (!bound && media && registration) {
          if (idleTarget(media, id)) return coordinator.update(id, registration);
          // Global Live reserves the work session without attaching a Daily media client.
          // Retain that source only on its own authorized endpoint, never as a target.
          if (
            authorized(media, id) &&
            liveSessionId?.(key, media) === id &&
            (localLastSeen.get(id) ?? 0) >= Date.now() - VOICE_OWNERSHIP_LEASE_MS
          ) {
            const owner = relay.sessionOwners.get(id, JSON.stringify([media.verifiedPrincipal, media.originHostId]));
            if (owner?.deviceId === media.logicalDeviceId && owner.instanceId === media.instanceId)
              return coordinator.update(id, { ...registration, eligible: false });
          }
          return coordinator.remove(id);
        }
        if (
          !media ||
          !bound ||
          !registration ||
          !matches(media, bound) ||
          !authorized(media, id) ||
          !authorized(bound, id) ||
          (localLastSeen.get(id) ?? 0) < Date.now() - VOICE_OWNERSHIP_LEASE_MS
        )
          return coordinator.remove(id);
        if (bound.registrationId === media.registrationId) return coordinator.update(id, registration);
        if (registration.active) return coordinator.remove(id);
        const { deviceId: _device, ...inactive } = registration;
        coordinator.update(id, inactive);
      };
      const unclaimed = (_media: PoHubMediaRegistration, id: string) =>
        !closed && !id.includes('/') && !sessionMedia.has(id) && relay.sessionOwners.available(id) && !unreleased(id);
      const dormant = (media: PoHubMediaRegistration) =>
        host.sessionService?.revive ? (host.mediaConnection?.(media)?.interactableDormantSessions?.() ?? []) : [];
      const dailyDirectory = (media: PoHubMediaRegistration) => {
        const rows: { sessionId: string; workspaceId?: string; label: string }[] = [];
        const add = ({
          sessionId,
          workspaceId,
          name,
        }: Pick<PoHubSessionScope, 'sessionId' | 'name' | 'workspaceId'>) => {
          if (unclaimed(media, sessionId))
            rows.push({ sessionId, workspaceId, label: name?.trim().slice(0, 80) || 'Voice session' });
        };
        for (const scope of scopes.values()) {
          const id = scope.sessionId;
          if (
            !sessionMedia.has(id) &&
            (!localRegistrations.has(id) || (localLastSeen.get(id) ?? 0) < Date.now() - VOICE_OWNERSHIP_LEASE_MS) &&
            authorized(media, id)
          )
            add(scope);
        }
        for (const row of dormant(media)) if (!scopes.has(row.sessionId)) add(row);
        return rows;
      };
      const coordinatorFor = (media: PoHubMediaRegistration): VoiceOwnershipCoordinator => {
        const key = poHubMediaScopeKey(media);
        const existing = coordinators.get(key);
        if (existing !== undefined) return existing;
        endpoints.set(key, media);
        let fingerprint = '';
        let revision = '';
        const devices = () => {
          const rows = [...endpoints.values()].filter(
            (endpoint) =>
              matches(media, endpoint) &&
              [...sessionMedia].some(
                ([id, bound]) =>
                  bound.registrationId === endpoint.registrationId &&
                  authorized(media, id) &&
                  authorized(endpoint, id) &&
                  (localLastSeen.get(id) ?? 0) >= Date.now() - VOICE_OWNERSHIP_LEASE_MS,
              ),
          );
          const next = JSON.stringify(rows.map((row) => row.registrationId));
          if (next !== fingerprint) {
            fingerprint = next;
            revision = globalThis.crypto.randomUUID();
          }
          return rows.map((row) => ({
            registrationId: row.registrationId,
            registrationGeneration: row.registrationGeneration,
            logicalDeviceId: row.logicalDeviceId,
            label:
              host.mediaConnection?.(row)?.client?.deviceName.trim().slice(0, 80) || row.logicalDeviceId.slice(0, 80),
            deviceCatalogRevision: revision,
          }));
        };
        const coordinator = new VoiceOwnershipCoordinator(
          {
            send: (id, command) => {
              if (parseRemoteSessionReference(id)) return sendCommand(id, command, media.verifiedPrincipal, media);
              const bound = sessionMedia.get(id);
              if (
                bound ? bound.registrationId !== media.registrationId || !authorized(media, id) : !idleTarget(media, id)
              )
                return Promise.reject(new OwnershipChannelError({ message: 'Voice device unavailable.' }));
              return sendCommand(id, command, media.verifiedPrincipal, media);
            },
          },
          (payload) => publishSelection(media, payload),
          {
            deviceId: media.logicalDeviceId,
            localTargetCurrent: (id) => {
              const bound = sessionMedia.get(id);
              return bound
                ? matches(media, bound) && authorized(media, id) && authorized(bound, id)
                : idleTarget(media, id);
            },
            async openDailyTarget(id, workspaceId, signal) {
              if (signal.aborted || !unclaimed(media, id)) return false;
              if (!scopes.has(id)) {
                if (
                  !host.sessionService?.revive ||
                  !dormant(media).some((row) => row.sessionId === id && row.workspaceId === workspaceId)
                )
                  return false;
                const result = await host.sessionService.revive(id);
                if (result === 'paused' || result === 'not_found') return false;
              }
              const scope = scopes.get(id);
              if (
                !scope ||
                scope.workspaceId !== workspaceId ||
                signal.aborted ||
                !unclaimed(media, id) ||
                !authorized(media, id)
              )
                return false;
              const response = await host.requestSessionApi(scope, {
                basePath: VOICE_MEDIA_API_BASE_PATH,
                path: VOICE_OWNERSHIP_ROUTES.openDaily,
                method: 'POST',
                signal,
              });
              if (!response.ok) {
                await response.body?.cancel();
                return false;
              }
              const snapshot = parseVoiceOwnershipSessionSnapshot(await response.json());
              const registration = snapshot?.registration;
              if (
                !registration?.eligible ||
                registration.active ||
                registration.deviceId ||
                snapshot?.activation ||
                snapshot?.handoff ||
                snapshot?.pendingTransfer ||
                signal.aborted ||
                scopes.get(id) !== scope ||
                !unclaimed(media, id) ||
                !authorized(media, id)
              )
                return false;
              // The authenticated session API is a fresh response, not a replay or a grant of media.
              applySnapshot(id, snapshot);
              return (
                idleTarget(media, id) &&
                localRegistrations.get(id)?.leaseId === registration.leaseId &&
                localRegistrations.get(id)?.revision === registration.revision
              );
            },
            idleTarget: (id) => idleTarget(media, id),
            reboundTarget: (id) => {
              const bound = sessionMedia.get(id);
              if (
                !bound ||
                !matches(media, bound) ||
                media.logicalDeviceId !== bound.logicalDeviceId ||
                bound.registrationId === media.registrationId ||
                bound.registrationGeneration <= media.registrationGeneration ||
                media.hubConnectionId !== bound.hubConnectionId ||
                media.instanceId !== bound.instanceId ||
                !authorized(media, id) ||
                !authorized(bound, id)
              )
                return undefined;
              return coordinators.get(poHubMediaScopeKey(bound));
            },
            checkColdTarget: (reference) => checkColdPairedVoiceTarget(relay, reference, media.verifiedPrincipal),
            warmTarget: (reference) => warmPairedVoiceTarget(relay, reference, media),
            releaseBlocked: (sessionId) => mediaRelease?.blocked({ sessionId, provenance: media }) ?? false,
            devices,
            current: () => !closed && !!host.mediaConnection?.(media),
            coordinatorForDevice: (endpoint) => {
              const target = [...endpoints.values()].find(
                (row) => row.registrationId === endpoint.registrationId && matches(media, row),
              );
              return target && coordinators.get(poHubMediaScopeKey(target));
            },
            now: () => Date.now(),
            createId: () => globalThis.crypto.randomUUID(),
            ...(liveSessionId ? { liveSessionId: () => liveSessionId(key, media) } : {}),
          },
        );
        coordinators.set(key, coordinator);
        launch(
          Effect.gen(function* () {
            while (!closed && coordinators.get(key) === coordinator) {
              yield* Effect.sleep(VOICE_OWNERSHIP_HEARTBEAT_MS);
              if (!closed && coordinators.get(key) === coordinator) yield* io(() => coordinator.renewActivation());
            }
          }),
        );
        for (const id of localRegistrations.keys()) update(key, coordinator, id);
        onStart?.(coordinator, key, media);
        scheduleRefresh();
        return coordinator;
      };
      const unregisterPeerOwnership = registerVoicePeerOwnership(relay, {
        discover: (principal) =>
          [...localRegistrations]
            .filter(
              ([sessionId]) =>
                !closed &&
                scopes.has(sessionId) &&
                principal &&
                sessionMedia.get(sessionId)?.verifiedPrincipal === principal &&
                authorized(sessionMedia.get(sessionId)!, sessionId) &&
                ([...coordinators.values()].some((coordinator) => coordinator.registration(sessionId) !== undefined) ||
                  (localLastSeen.get(sessionId) ?? 0) >= Date.now() - VOICE_OWNERSHIP_LEASE_MS),
            )
            .map(([sessionId, registration]) => ({ sessionId, registration, verifiedPrincipal: principal })),
        registration: pairedRegistration,
        command: (sessionId, command, principal, expectedMedia) =>
          expectedMedia && principal === expectedMedia.verifiedPrincipal && pairedRegistration(sessionId, expectedMedia)
            ? sendCommand(sessionId, command, principal)
            : Promise.reject(new OwnershipChannelError({ message: 'Voice device unavailable.' })),
      });

      const remember = (scope: string, key: string, history = handledRequests): boolean => {
        let requests = history.get(scope);
        if (requests === undefined) {
          requests = new Set<string>();
          history.set(scope, requests);
        }
        if (requests.has(key)) return false;
        requests.add(key);
        if (requests.size > MAX_HANDLED_REQUESTS) {
          const oldest = requests.values().next().value;
          if (oldest !== undefined) requests.delete(oldest);
        }
        return true;
      };

      const discoveryAt = new Map<string, number>();
      const refreshRemoteTargets = Effect.fnUntraced(function* () {
        const rounds = new Map<string, Awaited<ReturnType<typeof discoverPairedVoiceRound>>>();
        for (const [key, media] of endpoints) {
          const coordinator = coordinators.get(key)!;
          if (!host.mediaConnection?.(media)) {
            endpoints.delete(key);
            coordinators.delete(key);
            liveRevisions.delete(key);
            handledRequests.delete(key);
            remoteSessions.delete(key);
            onClose?.(key, media);
            continue;
          }
          const principal = media.verifiedPrincipal;
          if (!rounds.has(principal)) {
            const now = performance.now();
            if (now - (discoveryAt.get(principal) ?? -Infinity) < REMOTE_DISCOVERY_MIN_INTERVAL_MS) continue;
            discoveryAt.set(principal, now);
            rounds.set(principal, yield* io(() => discoverPairedVoiceRound(relay, lifetime.signal, principal)));
          }
          const result = rounds.get(principal);
          if (closed || !result || !host.mediaConnection?.(media)) continue;
          const targets = result.targets.filter((row) => row.verifiedPrincipal === media.verifiedPrincipal);
          const next = new Set(targets.map((row) => row.sessionId));
          for (const id of result.coldTargets ?? []) {
            if (next.has(id) || !parseRemoteSessionReference(id)) continue;
            next.add(id);
            coordinator.updateColdTarget(id, warmPairedVoiceTarget(relay, id, media));
          }
          for (const id of remoteSessions.get(key) ?? []) {
            if (result.skipped.has(id)) next.add(id);
            else if (!next.has(id)) coordinator.remove(id);
          }
          remoteSessions.set(key, next);
          for (const target of targets) coordinator.update(target.sessionId, target.registration);
        }
        const active = new Set([...endpoints.values()].map((row) => row.verifiedPrincipal));
        for (const principal of discoveryAt.keys()) if (!active.has(principal)) discoveryAt.delete(principal);
      });

      const publishDeviceCatalogs = Effect.fnUntraced(function* (
        deviceId: string,
        coordinator: VoiceOwnershipCoordinator,
      ) {
        const sourceMedia = endpoints.get(deviceId);
        coordinator.setDailyDirectory(sourceMedia && coordinator.activeSessionId() ? dailyDirectory(sourceMedia) : []);
        const revision = coordinator.catalogRevision(); // Prune before testing freshness.
        const now = Date.now();
        const pending = new Map<string, Delivery>();
        for (const [id, scope] of scopes) {
          const registration = localRegistrations.get(id);
          if (!registration || sessionMedia.get(id)?.registrationId !== endpoints.get(deviceId)?.registrationId)
            continue;
          let state = deliveries.get(id);
          if (
            !state ||
            state.scope !== scope ||
            state.deviceId !== deviceId ||
            state.leaseId !== registration.leaseId
          ) {
            state = { scope, deviceId, leaseId: registration.leaseId, failures: 0, retryAt: 0 };
            deliveries.set(id, state);
          }
          if (state.revision === revision || state.retryAt > now) continue;
          if (coordinator.registration(id)?.leaseId === state.leaseId) pending.set(id, state);
        }
        // Live has no Daily catalog delivery to acknowledge. Refresh its selected
        // route once per changed revision, including when its last target disappears.
        if (!pending.size) {
          const endpoint = endpoints.get(deviceId);
          if (endpoint && liveSessionId?.(deviceId, endpoint) && liveRevisions.get(deviceId) !== revision) {
            liveRevisions.set(deviceId, revision);
            onCatalogChange?.(coordinator, deviceId, endpoint);
          }
          return;
        }
        const current = (id: string) => !closed && pending.has(id) && deliveries.get(id) === pending.get(id);
        let changed = false;
        const failures = yield* io(() =>
          coordinator.publishCatalogs([...pending.keys()], current, (id, sentRevision) => {
            const state = pending.get(id)!;
            state.revision = sentRevision;
            state.failures = state.retryAt = 0;
            if (state.notice !== undefined) {
              delete state.notice;
              host.onNotice(`voice ownership catalog recovered (${id})`);
            }
            changed = true;
          }),
        );
        if (closed) return;
        for (const { sessionId, error } of failures) {
          if (!current(sessionId)) continue;
          const state = pending.get(sessionId)!;
          const delay = Math.min(CATALOG_RETRY_BASE_MS * 2 ** state.failures, CATALOG_RETRY_MAX_MS);
          state.failures++;
          state.retryAt = Date.now() + delay;
          const reason = error instanceof Error ? error.message : String(error);
          if (state.notice === reason) continue;
          state.notice = reason;
          host.onNotice(`voice ownership catalog update failed (${sessionId}: ${reason})`);
        }
        if (changed && endpoints.has(deviceId)) {
          liveRevisions.set(deviceId, revision);
          onCatalogChange?.(coordinator, deviceId, endpoints.get(deviceId)!);
        }
        if (revision !== coordinator.catalogRevision()) catalogDirty.add(deviceId);
      });

      const scheduleDeviceCatalogs = (deviceId: string, coordinator: VoiceOwnershipCoordinator): void => {
        if (closed) return;
        catalogDirty.add(deviceId);
        if (catalogRunning.has(deviceId)) return;
        catalogRunning.add(deviceId);
        launch(
          Effect.gen(function* () {
            while (catalogDirty.delete(deviceId) && !closed) yield* publishDeviceCatalogs(deviceId, coordinator);
          }).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                catalogRunning.delete(deviceId);
                if (catalogDirty.has(deviceId) && !closed) scheduleDeviceCatalogs(deviceId, coordinator);
              }),
            ),
          ),
        );
      };

      const scheduleRefresh = (): void => {
        if (closed) return;
        dirty = true;
        if (running) return;
        running = true;
        launch(
          Effect.gen(function* () {
            while (dirty && !closed) {
              dirty = false;
              yield* refreshRemoteTargets();
              if (!closed)
                for (const [deviceId, coordinator] of coordinators) scheduleDeviceCatalogs(deviceId, coordinator);
            }
          }).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                running = false;
                if (dirty && !closed) scheduleRefresh();
              }),
            ),
          ),
        );
      };

      const processSnapshot = Effect.fnUntraced(function* (sessionId: string, snapshot: VoiceOwnershipSessionSnapshot) {
        const media = sessionMedia.get(sessionId);
        if (!media || !authorized(media, sessionId)) return;
        const deviceId = poHubMediaScopeKey(media);
        const coordinator = coordinatorFor(media);
        const pending = snapshot.pendingTransfer;
        if (
          pending &&
          (pending.phase === 'waiting' ||
            remember(deviceId, JSON.stringify([sessionId, pending.request.requestId, pending.phase])))
        )
          coordinator.pendingTransfer(sessionId, pending);
        const handoff = snapshot.handoff;
        const request = handoff ?? snapshot.activation;
        if (!request) return;
        const fresh = handoff
          ? remember(deviceId, JSON.stringify([sessionId, 'handoff', request.requestId]))
          : remember(sessionId, JSON.stringify([snapshot.registration?.leaseId, request.requestId]), activations);
        if (!fresh) return;
        const label = 'voice ' + (handoff ? 'handoff' : 'activation') + ' requested by ' + sessionId;
        const attempt = yield* Effect.result(
          io(() =>
            handoff
              ? coordinator.handoff(sessionId, handoff.handle, handoff.catalogRevision, handoff.requestId, handoff)
              : coordinator.activate(sessionId, request.requestId),
          ),
        );
        if (closed) return;
        if (handoff && (Result.isFailure(attempt) || !attempt.success)) coordinator.rejectWaiting(handoff.requestId);
        if (Result.isFailure(attempt)) host.onNotice(label + ' failed (' + attempt.failure.message + ')');
        else if (!attempt.success) host.onNotice(label + ' was rejected');
        const scope = scopes.get(sessionId);
        if (
          !handoff &&
          (Result.isFailure(attempt) || !attempt.success) &&
          scope &&
          sessionMedia.get(sessionId)?.registrationId === media.registrationId &&
          sessionMedia.get(sessionId)?.registrationGeneration === media.registrationGeneration &&
          authorized(media, sessionId) &&
          localRegistrations.get(sessionId)?.leaseId === snapshot.registration?.leaseId
        ) {
          const rejected = yield* io(async () => {
            const response = await host.requestSessionApi(scope, {
              basePath: VOICE_MEDIA_API_BASE_PATH,
              path: VOICE_OWNERSHIP_ROUTES.reject,
              method: 'POST',
              body: JSON.stringify({
                requestId: request.requestId,
                leaseId: snapshot.registration?.leaseId,
                registrationId: media.registrationId,
              }),
              signal: lifetime.signal,
            });
            await response.body?.cancel();
            return response.ok;
          }).pipe(Effect.result);
          if (!closed && (Result.isFailure(rejected) || !rejected.success))
            host.onNotice('Voice activation was refused but the session could not confirm the refusal.');
        }
      });

      const forget = (id: string) => {
        deliveries.delete(id);
        sessionMedia.delete(id);
        localRegistrations.delete(id);
        localLastSeen.delete(id);
        for (const coordinator of coordinators.values()) coordinator.remove(id);
      };

      let localRefreshPending = false;
      const scheduleLocalCatalogs = () => {
        if (closed || localRefreshPending) return;
        localRefreshPending = true;
        queueMicrotask(() => {
          localRefreshPending = false;
          if (!closed) for (const [id, coordinator] of coordinators) scheduleDeviceCatalogs(id, coordinator);
        });
      };
      const applySnapshot = (sessionId: string, value: unknown, replayed = false): void => {
        if (closed) return;
        const { mediaRegistration: media, payload } = directPayload(value);
        const snapshot = parseVoiceOwnershipSessionSnapshot(payload);
        if (snapshot?.registration === undefined) {
          forget(sessionId);
          scheduleLocalCatalogs();
          return;
        }
        // A replayed snapshot has no age and would renew the lease of a stopped runtime.
        // Live runtimes republish on every sync, so only fresh snapshots register.
        if (replayed) return;
        // A fresh, ownerless local heartbeat is a candidate only. It cannot request
        // activation, advertise devices, or receive a source's catalog or media lease.
        if (
          media === undefined &&
          !sessionId.includes('/') &&
          !snapshot.registration.active &&
          snapshot.registration.eligible &&
          snapshot.registration.deviceId === undefined &&
          !snapshot.activation &&
          !snapshot.handoff &&
          !snapshot.pendingTransfer
        ) {
          if (sessionMedia.has(sessionId)) forget(sessionId);
          const previous = localRegistrations.get(sessionId);
          if (previous?.leaseId === snapshot.registration.leaseId && previous.revision > snapshot.registration.revision)
            return;
          localRegistrations.set(sessionId, snapshot.registration);
          localLastSeen.set(sessionId, Date.now());
          for (const [key, coordinator] of coordinators) update(key, coordinator, sessionId);
          scheduleLocalCatalogs();
          return;
        }
        const paired = media && !authorized(media, sessionId) && pairedVoiceMediaAuthorized(relay, sessionId, media);
        if (
          !media ||
          !isPoClientToken(media.logicalDeviceId) ||
          (!paired && !authorized(media, sessionId)) ||
          (snapshot.registration.deviceId !== undefined && snapshot.registration.deviceId !== media.logicalDeviceId)
        ) {
          forget(sessionId);
          scheduleLocalCatalogs();
          return;
        }
        const prior = sessionMedia.get(sessionId);
        if (
          prior &&
          prior.hubConnectionId === media.hubConnectionId &&
          prior.registrationGeneration > media.registrationGeneration
        )
          return;
        if (
          prior?.registrationId !== media.registrationId ||
          prior.registrationGeneration !== media.registrationGeneration
        )
          forget(sessionId);
        sessionMedia.set(sessionId, media);
        const previous = localRegistrations.get(sessionId);
        if (previous?.leaseId === snapshot.registration.leaseId && previous.revision > snapshot.registration.revision)
          return;
        if (previous?.leaseId !== snapshot.registration.leaseId || previous.deviceId !== snapshot.registration.deviceId)
          deliveries.delete(sessionId);
        localRegistrations.set(sessionId, snapshot.registration);
        localLastSeen.set(sessionId, Date.now());
        if (paired) return;
        coordinatorFor(media);
        for (const [key, coordinator] of coordinators) update(key, coordinator, sessionId);
        launch(processSnapshot(sessionId, snapshot));
        scheduleLocalCatalogs();
      };

      const source: PoHubChannelSource = {
        payloadFor(scope, connection) {
          const media = connection?.mediaRegistration;
          if (
            closed ||
            !media ||
            media.hubConnectionId !== connection.connectionId ||
            !isPoClientToken(media.logicalDeviceId) ||
            !authorized(media, scope.sessionId)
          )
            return undefined;
          return coordinatorFor(media).payload();
        },
        sessionAdded(scope) {
          if (closed) return;
          if (scopes.has(scope.sessionId) && scopes.get(scope.sessionId) !== scope) forget(scope.sessionId);
          scopes.set(scope.sessionId, scope);
          subscriptions.get(scope.sessionId)?.();
          let replaying = true;
          const unsubscribe = host.directEvents.subscribe(
            VOICE_OWNERSHIP_FRAME_TYPE,
            scope.sessionId,
            (payload) => {
              if (scopes.get(scope.sessionId) === scope) applySnapshot(scope.sessionId, payload, replaying);
            },
            { replayLatest: true },
          );
          replaying = false;
          subscriptions.set(scope.sessionId, unsubscribe);
          scheduleRefresh();
          if (!refreshing) {
            refreshing = true;
            launch(
              Effect.callback<never>((_resume) => {
                // Preserve unref: discovery alone must never keep a Node host alive.
                const timer = setInterval(scheduleRefresh, REMOTE_DISCOVERY_REFRESH_MS);
                timer.unref?.();
                return Effect.sync(() => clearInterval(timer));
              }),
            );
          }
        },
        sessionRemoved(sessionId) {
          subscriptions.get(sessionId)?.();
          subscriptions.delete(sessionId);
          scopes.delete(sessionId);
          activations.delete(sessionId);
          forget(sessionId);
          scheduleRefresh();
        },
        close() {
          closed = true;
          lifetime.abort();
          dirty = false;
          deliveries.clear();
          for (const unsubscribe of subscriptions.values()) unsubscribe();
          subscriptions.clear();
          scopes.clear();
          localRegistrations.clear();
          localLastSeen.clear();
          remoteSessions.clear();
          discoveryAt.clear();
          handledRequests.clear();
          activations.clear();
          liveRevisions.clear();
          catalogDirty.clear();
          catalogRunning.clear();
          unregisterPeerOwnership();
          for (const deviceId of coordinators.keys()) onClose?.(deviceId, endpoints.get(deviceId)!);
          coordinators.clear();
          sessionMedia.clear();
          endpoints.clear();
        },
      };
      return source;
    },
  };
}
