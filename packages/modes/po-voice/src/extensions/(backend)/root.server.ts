import { type PoConfig } from '@agimon-ai/po-config';
import type { PoApi } from '@agimon-ai/po-core/packageApi';
import type { FileSystem } from '@agimon-ai/po-core/platform';
import { defineRoot, PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import {
  PO_FS_CONTRACT,
  PO_HOST_CRYPTO_CONTRACT,
  PO_HOST_RUNTIME_CONTRACT,
  PO_DESKTOP_REVOCATION_CONTRACT,
  PO_HOST_MEDIA_RELEASE_CONTRACT,
  PO_SERVER_HOST_CONTRACT,
  PO_SERVER_SCOPE_CONTRACT,
  type PoServerHostService,
} from '@agimon-ai/po-core/serverPlugin';
import {
  CODEX_PROVIDER_ID,
  PO_CODEX_CONNECTOR_SCOPES,
  PO_PROVIDER_CAPABILITIES_CONTRACT,
} from '@agimon-ai/po-core/sharedModels';
import { PO_PEER_REPLAY_CONTRACT, PO_SESSION_PEERS_CONTRACT, parseRemoteSessionReference } from '@agimon-ai/po-network';
import { Path, type Context, Effect, Exit } from 'effect';

import { VOICE_LIVE_CONTRACT } from '../../schemas/contracts';
import { createCallLauncher } from '../../services/callLauncher';
import { voiceMediaRegistration } from '../../services/clientMediaApi';
import { whisperRuntimeFromSpool } from '../../services/fileTurnSpool/sync';
import type { GlobalLiveNativeTransfer, GlobalLiveReceipts } from '../../services/globalLiveCompanion/type';
import { GlobalLiveManager } from '../../services/globalLiveManager';
import type { VoiceInfrastructureRuntime } from '../../services/infrastructure';
import { verifiedLocalLoopback } from '../../services/realtimeMediaBroker';
import { createRealtimeRuntime, voiceHostSettings, type RealtimeRuntimeOptions } from '../../services/realtimeRuntime';
import {
  createVoiceMediaWakeChannel,
  createVoiceOwnershipChannel,
  createVoiceReceiptChannel,
} from '../../services/voiceMediaHubChannel';
import type { VoiceOwnershipCoordinator } from '../../services/voiceOwnershipCoordinator';
import {
  createVoicePeerRelayState,
  isPairedVoiceTargetGranted,
  type VoicePeerRelayState,
} from '../../services/voicePeerRelay';
import { createVoiceReadinessApi } from '../../services/voiceReadinessApi';
import type { WhisperRuntime } from '../../services/whisper';
import { VOICE_MEDIA_API_BASE_PATH } from '../../types/clientMedia';
import { VOICE_GLOBAL_ROOT_ID, type VoiceGlobalRoot } from './_lib/globalRoot';
import { borrowVoiceTelemetry, isLiveDiagnostic } from './_lib/telemetry';

/**
 * Built once at the outermost level running this build, and shared with the levels inside it. Only a
 * root built at the global level owns the Live companion; a hub-less session builds one with the relay alone.
 */
export default defineRoot(
  Effect.gen(function* () {
    const host = yield* PO_SERVER_HOST_CONTRACT;
    const mediaRelease = yield* PO_HOST_MEDIA_RELEASE_CONTRACT;
    const desktopRevocation = yield* PO_DESKTOP_REVOCATION_CONTRACT;
    const scope = yield* PO_SERVER_SCOPE_CONTRACT;
    const path = yield* Path.Path;
    const hostCrypto = scope.resolve(PO_HOST_CRYPTO_CONTRACT);
    const relay = createVoicePeerRelayState(path, () => scope.resolve(PO_PEER_REPLAY_CONTRACT), {
      hostCrypto,
      readPeerConfig: () => scope.resolve(PO_SESSION_PEERS_CONTRACT)?.current(),
    });
    const local: VoiceGlobalRoot = { relay };
    if (host.scope !== 'host') return local;
    const providerCapabilities = scope.resolve(PO_PROVIDER_CAPABILITIES_CONTRACT);
    if (providerCapabilities !== undefined) {
      const releaseScopes = providerCapabilities.requestScopes(CODEX_PROVIDER_ID, PO_CODEX_CONNECTOR_SCOPES, {
        pluginId: '@agimon-ai/po-voice',
        capability: 'connectors',
      });
      yield* Effect.addFinalizer(() => Effect.sync(releaseScopes));
    }
    const fileSystem = scope.resolve(PO_FS_CONTRACT);
    const hostRuntime = scope.resolve(PO_HOST_RUNTIME_CONTRACT);
    const whisperRuntime = hostRuntime?.privateSpoolFiles
      ? whisperRuntimeFromSpool(hostRuntime.privateSpoolFiles)
      : undefined;
    const infrastructureRuntime: VoiceInfrastructureRuntime | undefined = hostRuntime
      ? {
          spoolFiles: hostRuntime.privateSpoolFiles,
          spawnExtendedProcess: hostRuntime.spawnExtendedProcess,
        }
      : undefined;
    if (!fileSystem) throw new Error('Global Voice requires the host filesystem.');
    const invocation = yield* PoInvocation;
    const { sink, instrument } = yield* borrowVoiceTelemetry;
    const hostSettings = voiceHostSettings(scope);
    const built = yield* Effect.acquireRelease(
      Effect.promise(() =>
        buildGlobalVoice(
          path,
          host,
          relay,
          fileSystem,
          hostSettings,
          invocation,
          sink,
          mediaRelease,
          desktopRevocation,
          hostCrypto,
          whisperRuntime,
          infrastructureRuntime,
        ),
      ),
      (voice) => Effect.promise(() => voice.stop()),
    );
    yield* built.start;
    // Every local session follows the companion and attaches its agent to it. Withdrawn before Voice stops.
    yield* Effect.acquireRelease(
      Effect.promise(() => scope.provide(VOICE_LIVE_CONTRACT, built.companion)),
      (withdraw) => Effect.promise(withdraw),
    );
    const hostRoot: VoiceGlobalRoot = {
      relay,
      voiceApi: instrument(built.voiceApi),
      mediaApi: instrument(built.mediaApi),
      companion: built.companion,
    };
    return hostRoot;
  }),
  {
    exclusive: true,
    enforcesMediaReleaseObligations: true,
    id: VOICE_GLOBAL_ROOT_ID,
    inject: [
      PO_HOST_CRYPTO_CONTRACT,
      PO_HOST_RUNTIME_CONTRACT,
      PO_HOST_MEDIA_RELEASE_CONTRACT,
      PO_DESKTOP_REVOCATION_CONTRACT,
    ],
    // Published here, not from a shared contract file: Edge has no companion and must not declare one.
    publishes: [VOICE_LIVE_CONTRACT],
  },
);

async function buildGlobalVoice(
  path: Path.Path,
  host: PoServerHostService,
  relay: VoicePeerRelayState,
  fileSystem: FileSystem,
  hostSettings: () => Promise<PoConfig>,
  invocation: Context.Service.Shape<typeof PoInvocation>,
  sink: Effect.Success<typeof borrowVoiceTelemetry>['sink'],
  mediaRelease: Context.Service.Shape<typeof PO_HOST_MEDIA_RELEASE_CONTRACT>,
  desktopRevocation: Context.Service.Shape<typeof PO_DESKTOP_REVOCATION_CONTRACT>,
  hostCrypto?: { readonly timingSafeEqual: NonNullable<RealtimeRuntimeOptions['timingSafeEqual']> },
  whisperRuntime?: WhisperRuntime,
  infrastructureRuntime?: VoiceInfrastructureRuntime,
) {
  const context = host.context;
  if (!context.homeDirectory) throw new Error('Global Voice requires the configured server home.');
  const receipts = (context as typeof context & { requestReceipts?: GlobalLiveReceipts }).requestReceipts;
  const coordinators = new Map<string, VoiceOwnershipCoordinator>();
  const realtime = createRealtimeRuntime({
    path,
    hybrid: { qualified: true, localLoopback: verifiedLocalLoopback },
    environment: context.environment,
    homeDirectory: context.homeDirectory,
    fileSystem,
    hostSettings,
    ...(hostCrypto ? { timingSafeEqual: (left, right) => hostCrypto.timingSafeEqual(left, right) } : {}),
  });
  const calls = new AbortController();
  let resolveDeviceName: ((deviceId: string) => Promise<string | undefined>) | undefined;
  const companion = await GlobalLiveManager.create({
    sessionOwners: relay.sessionOwners,
    broker: {
      requireRegistration: true,
      mediaRelease,
      mediaArbitration: context.mediaArbitration,
      realtimeProvider: realtime.provider,
      resolveDeviceName: (deviceId) => resolveDeviceName?.(deviceId) ?? Promise.resolve(undefined),
    },
    companion: {
      hostPath: relay.authority.path,
      peerRuntime: relay.authority.runtime,
      mediaRelease,
      desktopRevocation,
      receipts,
      homeDirectory: context.homeDirectory,
      onNotice: (message) => context.onNotice(message),
      launch: createCallLauncher(calls.signal),
      readiness: (signal) => realtime.readiness(signal),
      signedIn: (signal) => realtime.signedIn(signal),
      telemetry: {
        async recordEvent(event, attributes) {
          if (!isLiveDiagnostic(event)) return;
          // Media, transcripts, raw identifiers and provider errors are stripped by the allowlisted sink.
          await sink.recordEvent(event, attributes);
        },
      },
    },
  });
  let retiring = false;
  const retire = () => {
    retiring = true;
    return companion.retire();
  };
  const mediaApi: PoApi = {
    basePath: VOICE_MEDIA_API_BASE_PATH,
    start(apiContext) {
      resolveDeviceName = async (deviceId) => (await apiContext.clientDevices?.get(deviceId))?.deviceName;
      return {
        retire,
        fetch: (request, _member, transport) => companion.fetchMedia(request, apiContext, transport),
        close: () => undefined,
      };
    },
  };
  const voiceApi: PoApi = {
    basePath: 'voice',
    start(apiContext) {
      const readiness = createVoiceReadinessApi(relay, hostSettings, whisperRuntime, infrastructureRuntime).start(
        apiContext,
      );
      return {
        retire,
        async fetch(request, _member, transport) {
          if (retiring) return new Response(null, { status: 503 });
          if (new URL(request.url).pathname === '/live/native-transfer') {
            if (!apiContext.hubToken || request.headers.get('authorization') !== `Bearer ${apiContext.hubToken}`)
              return Response.json({ error: 'Unauthorized.' }, { status: 401 });
            if (request.method !== 'POST') return Response.json({ error: 'Not found.' }, { status: 404 });
            const media = voiceMediaRegistration(request, transport);
            if (!media) return Response.json({ error: 'deviceUnavailable' }, { status: 403 });
            let input: Partial<GlobalLiveNativeTransfer> | undefined;
            const decoded = await invocation.runExit(
              Effect.tryPromise({
                try: (): Promise<unknown> => request.json(),
                catch: () => ({ _tag: 'MalformedNativeTransfer' as const }),
              }).pipe(
                Effect.tap((value) =>
                  Effect.sync(() => {
                    input = value as typeof input;
                  }),
                ),
                Effect.asVoid,
                Effect.withSpan('po_voice.native_transfer.decode', {}, { captureStackTrace: false }),
              ),
            );
            if (Exit.isFailure(decoded))
              return Response.json({ error: 'Invalid native Voice transfer.' }, { status: 400 });
            if (
              !input ||
              typeof input.sourceSessionId !== 'string' ||
              !input.sourceSessionId ||
              input.sourceSessionId.length > 256 ||
              typeof input.activationId !== 'string' ||
              !input.activationId ||
              input.activationId.length > 256 ||
              !Number.isSafeInteger(input.routeGeneration) ||
              typeof input.sessionIncarnation !== 'string' ||
              !input.sessionIncarnation ||
              input.sessionIncarnation.length > 256 ||
              !Number.isSafeInteger(input.ordinal) ||
              (input.ordinal ?? 0) < 1 ||
              typeof input.catalogRevision !== 'string' ||
              !input.catalogRevision ||
              input.catalogRevision.length > 256 ||
              [input.targetDeviceId, input.deviceCatalogRevision, input.registrationId].some(
                (value) => value !== undefined && (typeof value !== 'string' || !value.trim() || value.length > 256),
              ) ||
              (!input.targetDeviceId &&
                (input.registrationId !== undefined || input.deviceCatalogRevision !== undefined))
            )
              return Response.json({ error: 'Invalid native Voice transfer.' }, { status: 400 });
            try {
              return Response.json(
                companion.nativeTransfer(
                  input as GlobalLiveNativeTransfer,
                  media,
                  (deviceId, source, ordinal, revision) => {
                    const target = coordinators.get(deviceId)?.resolveLiveTarget(source, ordinal, revision);
                    return target &&
                      (parseRemoteSessionReference(target) === undefined ||
                        isPairedVoiceTargetGranted(
                          relay.authority.path,
                          context.homeDirectory!,
                          target,
                          relay.authority.runtime,
                        ))
                      ? target
                      : undefined;
                  },
                ),
                { status: 202 },
              );
            } catch (error) {
              const message = error instanceof Error ? error.message : String(error);
              const status = message === 'deviceUnavailable' ? 403 : message === 'ambiguousDevice' ? 400 : 409;
              return Response.json({ error: message }, { status });
            }
          }
          return new URL(request.url).pathname.startsWith('/live/')
            ? companion.fetchVoice(request, transport)
            : readiness.fetch(request, _member, transport);
        },
        close() {
          readiness.close();
        },
      };
    },
  };
  return {
    companion,
    voiceApi,
    mediaApi,
    start: Effect.gen(function* () {
      yield* Effect.addFinalizer(() => Effect.sync(() => calls.abort()));
      const channelRegistration = host.registerChannel(createVoiceMediaWakeChannel());
      yield* Effect.addFinalizer(() => Effect.sync(() => channelRegistration.dispose()));
      if (!channelRegistration.mounted) throw new Error('Global Voice could not claim its hub channel.');
      const receiptRegistration = host.registerChannel(createVoiceReceiptChannel());
      yield* Effect.addFinalizer(() => Effect.sync(() => receiptRegistration.dispose()));
      if (!receiptRegistration.mounted) throw new Error('Global Voice could not claim its receipt channel.');
      const ownershipChannel = createVoiceOwnershipChannel(
        relay.authority.path,
        (owner, deviceId, registration) => {
          coordinators.set(deviceId, owner);
          companion.setCatalog(deviceId, owner, registration);
        },
        (deviceId) => {
          coordinators.delete(deviceId);
          companion.setCatalog(deviceId, undefined);
        },
        (_owner, deviceId) => {
          void companion
            .refreshSelectedCatalog(deviceId)
            .catch((error: unknown) =>
              context.onNotice(
                `Global Voice catalog update failed: ${error instanceof Error ? error.message : String(error)}`,
              ),
            );
        },
        (deviceId) => companion.liveSessionId(deviceId),
        relay,
        mediaRelease,
      );
      const ownershipRegistration = host.registerChannel({
        ...ownershipChannel,
        start(hub) {
          // Wake channels are shadowed by narrower mounts; ownership sees every local agent.
          companion.bind(hub);
          const source = ownershipChannel.start(hub);
          return {
            ...source,
            sessionAdded(scope) {
              source.sessionAdded?.(scope);
              companion.sessionAdded(scope);
            },
            sessionRemoved(sessionId) {
              companion.sessionRemoved(sessionId);
              source.sessionRemoved?.(sessionId);
            },
            close() {
              companion.unbind(hub);
              source.close();
            },
          };
        },
      });
      yield* Effect.addFinalizer(() => Effect.sync(() => ownershipRegistration.dispose()));
      if (!ownershipRegistration.mounted) throw new Error('Global Voice could not claim its ownership channel.');
    }),
    async stop() {
      try {
        await companion.close();
      } finally {
        coordinators.clear();
      }
    },
  };
}
