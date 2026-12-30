import { PoHeadlessHost } from '@agimon-ai/po-core/headless';
import { LIVE_ACTIVATION_CONTEXT_CONTRACT } from '@agimon-ai/po-core/liveDesktop';
import type { PoApi } from '@agimon-ai/po-core/packageApi';
import { defineRoot } from '@agimon-ai/po-core/pluginAbi';
import {
  PO_FS_CONTRACT,
  PO_HOST_CRYPTO_CONTRACT,
  PO_HOST_PROCESS_CONTRACT,
  PO_HOST_RUNTIME_CONTRACT,
  PO_PACKAGE_RESOURCE_CONTRACT,
  PO_HOST_MEDIA_RELEASE_CONTRACT,
  PO_SERVER_HOST_CONTRACT,
  PO_SERVER_SCOPE_CONTRACT,
  PO_WORKER_THREADS_CONTRACT,
} from '@agimon-ai/po-core/serverPlugin';
import { Effect, Path } from 'effect';

import { borrowVoiceTelemetry } from '../../../(backend)/_lib/telemetry';
import globalRoot from '../../../(backend)/root.server';
import { VoiceMediaBroker } from '../../../../services/clientMediaApi';
import { whisperRuntimeFromSpool } from '../../../../services/fileTurnSpool/sync';
import { verifiedLocalLoopback } from '../../../../services/realtimeMediaBroker';
import { createRealtimeRuntime, voiceHostSettings } from '../../../../services/realtimeRuntime';
import { createVoiceServer } from '../../../../services/voiceServer';
import { createVoiceSessionApi } from '../../../../services/voiceSessionApi';
import { VOICE_MEDIA_API_BASE_PATH } from '../../../../types/clientMedia';
import { followSettings, mountVoiceSession, type VoiceSessionRoot } from './_lib/session';

export default defineRoot(
  Effect.gen(function* () {
    const agent = yield* PoHeadlessHost;
    const host = yield* PO_SERVER_HOST_CONTRACT;
    const mediaRelease = yield* PO_HOST_MEDIA_RELEASE_CONTRACT;
    const scope = yield* PO_SERVER_SCOPE_CONTRACT;
    const { relay } = yield* globalRoot.tag;
    const { directEvents, homeDirectory, sessionId, internalToken, hubToken } = host.context;
    if (!directEvents || !homeDirectory) throw new Error('Voice requires a media event bus and server home.');
    const fileSystem = scope.resolve(PO_FS_CONTRACT);
    const hostCrypto = scope.resolve(PO_HOST_CRYPTO_CONTRACT);
    const hostProcess = scope.resolve(PO_HOST_PROCESS_CONTRACT);
    const hostRuntime = scope.resolve(PO_HOST_RUNTIME_CONTRACT);
    const workerThreads = scope.resolve(PO_WORKER_THREADS_CONTRACT);
    const whisperRuntime = hostRuntime?.privateSpoolFiles
      ? whisperRuntimeFromSpool(hostRuntime.privateSpoolFiles)
      : undefined;
    const infrastructureRuntime = {
      spoolFiles: hostRuntime?.privateSpoolFiles,
      spawnExtendedProcess: hostRuntime?.spawnExtendedProcess,
      platform: hostProcess?.platform,
    };
    if (!fileSystem) throw new Error('Voice requires the host filesystem.');
    const path = yield* Path.Path;
    const spoolFiles = hostRuntime?.privateSpoolFiles;
    const workerUrlRuntime =
      spoolFiles?.fileURLToPath && spoolFiles.pathToFileURL
        ? {
            path,
            exists: (filePath: string) => spoolFiles.exists(filePath),
            fileURLToPath: (url: string | URL) => spoolFiles.fileURLToPath!(url),
            pathToFileURL: (filePath: string) => spoolFiles.pathToFileURL!(filePath),
          }
        : undefined;
    const settings = yield* Effect.acquireRelease(
      Effect.sync(() => followSettings(scope)),
      ({ stop }) => Effect.sync(stop),
    );
    const broker = new VoiceMediaBroker({
      requireRegistration: true,
      mediaRelease,
      directEvents,
      sessionId,
      internalToken,
      hubToken,
      mediaArbitration: host.context.mediaArbitration,
      sessionOwners: relay.sessionOwners,
      resolveDeviceName: async (deviceId) => (await host.context.clientDevices?.get(deviceId))?.deviceName,
      realtimeProvider: createRealtimeRuntime({
        path,
        hybrid: { qualified: true, localLoopback: verifiedLocalLoopback },
        environment: host.context.environment,
        homeDirectory,
        fileSystem,
        hostSettings: voiceHostSettings(scope),
        ...(hostCrypto ? { timingSafeEqual: (left, right) => hostCrypto.timingSafeEqual(left, right) } : {}),
      }).provider,
    });
    yield* Effect.addFinalizer(() => Effect.sync(() => broker.close()));
    const { sink, instrument, logger } = yield* borrowVoiceTelemetry;
    const voice = createVoiceServer(
      agent,
      broker,
      homeDirectory,
      hubToken,
      host.context.peerAgents,
      host.context.requestApi === undefined ? undefined : (...args) => host.context.requestApi!(...args),
      settings.read,
      undefined,
      fileSystem,
      scope.resolve(PO_PACKAGE_RESOURCE_CONTRACT),
      sink,
      directEvents,
      mediaRelease,
      () => host.context.sessionCommunication?.sessionName,
      host.context.publishVoicePresence ? (presence) => host.context.publishVoicePresence?.(presence) : undefined,
      whisperRuntime,
      workerThreads,
      path,
      infrastructureRuntime,
      workerUrlRuntime,
      logger,
    );
    yield* Effect.addFinalizer(() => Effect.promise(() => voice.close()));
    const sessionMedia = createVoiceSessionApi({
      directEvents,
      media: broker,
      voice,
      projectRoot: agent.context.repoRoot,
      environment: agent.context.environment,
      load: settings.snapshot,
      homeDirectory,
      fileSystem,
      whisperRuntime,
      infrastructureRuntime,
    });
    const mediaApi: PoApi = { basePath: VOICE_MEDIA_API_BASE_PATH, start: () => sessionMedia };
    const value: VoiceSessionRoot = yield* mountVoiceSession({
      agent,
      scope,
      relay,
      broker: sessionMedia,
      voice,
      mediaApi,
      instrument,
      onNotice: (message) => host.context.onNotice(message),
    });
    return value;
  }),
  {
    exclusive: true,
    enforcesMediaReleaseObligations: true,
    id: '@agimon-ai/po-voice/session',
    inject: [
      PoHeadlessHost,
      PO_HOST_CRYPTO_CONTRACT,
      PO_HOST_RUNTIME_CONTRACT,
      PO_HOST_MEDIA_RELEASE_CONTRACT,
      PO_WORKER_THREADS_CONTRACT,
    ],
    publishes: [LIVE_ACTIVATION_CONTEXT_CONTRACT],
  },
);
