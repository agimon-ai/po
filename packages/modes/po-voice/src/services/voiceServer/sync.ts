import type { PoConfig } from '@agimon-ai/po-config';
import { CHATGPT_SIGN_IN_HINT } from '@agimon-ai/po-core/chatgptAuth';
import { poHomeDirectory } from '@agimon-ai/po-core/piSettings';
import type { FileSystem } from '@agimon-ai/po-core/platform';
import type { PoWorkerThreadsService } from '@agimon-ai/po-core/serverPlugin';
import type { Path } from 'effect';

import type { VoiceSpeech } from '../../schemas/contracts';
import type { IVoiceMediaHostConnection } from '../../types';
import {
  ExecutableResolver,
  MacOsSayPcmSynthesizer,
  SessionBinaryProcessSpawner,
  type VoiceInfrastructureRuntime,
} from '../infrastructure';
import type { VoiceLogger } from '../voiceLogger';
import { createVoiceReadiness } from '../voiceReadiness';
import {
  findVoiceWorkerUrl,
  VoiceWorkerClient,
  type VoiceWorkerClientOptions,
  type VoiceWorkerUrlRuntime,
} from '../voiceWorkerClient/sync';
import { serveVoiceWorkerMedia } from '../voiceWorkerMedia/sync';
import type { VoiceWorkerHandle } from '../voiceWorkerSupervisor';
import type { WhisperRuntime } from '../whisper';
export function createVoiceServerDependencies(input: {
  homeDirectory: string;
  sessionId: string;
  repoRoot: string;
  environment: Record<string, string | undefined>;
  media: IVoiceMediaHostConnection;
  speech?: VoiceSpeech;
  load: () => PoConfig;
  fileSystem?: FileSystem;
  readinessSignal: AbortSignal;
  whisperRuntime?: WhisperRuntime;
  workerThreads?: Pick<PoWorkerThreadsService, 'startVoiceWorker'>;
  path?: Pick<Path.Path, 'join' | 'resolve'>;
  infrastructureRuntime?: VoiceInfrastructureRuntime;
  workerUrlRuntime?: VoiceWorkerUrlRuntime;
  logger?: VoiceLogger;
}) {
  let check: ReturnType<typeof createVoiceReadiness> | undefined;
  return {
    supportsLive: true,
    liveSignInHint: CHATGPT_SIGN_IN_HINT,
    spoolDirectory: input.path
      ? input.path.join(
          poHomeDirectory(input.homeDirectory, input.environment, input.path),
          'voice',
          'spool',
          input.sessionId,
        )
      : '',
    clientFactory: (options: VoiceWorkerClientOptions) => {
      const startVoiceWorker = input.workerThreads?.startVoiceWorker;
      const env = { ...input.environment };
      const workerFactory =
        options.workerFactory ??
        (startVoiceWorker
          ? () => {
              const workerUrl = findVoiceWorkerUrl(options.importUrl ?? import.meta.url, input.workerUrlRuntime);
              const handle = startVoiceWorker({
                moduleUrl: workerUrl.href,
                environment: env,
                withMediaChannel: true,
              });
              if (!handle.mediaPort) return handle as VoiceWorkerHandle;
              const closeMedia = serveVoiceWorkerMedia(handle.mediaPort, input.media, options.logger ?? input.logger);
              handle.on('exit', () => {
                void closeMedia();
              });
              handle.on('error', () => {
                void closeMedia();
              });
              return Object.assign(handle, { closeMedia }) as VoiceWorkerHandle;
            }
          : undefined);
      const logger = options.logger ?? input.logger;
      return new VoiceWorkerClient({
        ...options,
        ...(workerFactory ? { workerFactory } : {}),
        ...(logger ? { logger } : {}),
        clientMedia: input.media,
        environment: env,
      });
    },
    synthesizer: new MacOsSayPcmSynthesizer(
      new ExecutableResolver(input.environment.PATH, input.infrastructureRuntime?.spoolFiles),
      new SessionBinaryProcessSpawner(input.environment, input.infrastructureRuntime?.spawnExtendedProcess),
      input.infrastructureRuntime?.spoolFiles,
    ),
    readiness: () => {
      if (!input.fileSystem) throw new Error('Voice readiness requires the host filesystem.');
      check ??= createVoiceReadiness(
        input.environment,
        input.readinessSignal,
        input.load,
        input.whisperRuntime,
        input.infrastructureRuntime,
      );
      return check();
    },
  };
}
