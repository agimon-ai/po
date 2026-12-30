import type { PoConfig } from '@agimon-ai/po-config';
import type { FileSystem } from '@agimon-ai/po-core/platform';
import type { PoWorkerThreadsService } from '@agimon-ai/po-core/serverPlugin';
import type { Path } from 'effect';

import type { VoiceSpeech } from '../../schemas/contracts';
import type { IVoiceMediaHostConnection } from '../../types';
import { EdgeVoiceCaptureClient } from '../edgeVoiceCaptureClient';
import type { VoiceInfrastructureRuntime } from '../infrastructure';
import type { VoiceWorkerClientOptions, VoiceWorkerUrlRuntime } from '../voiceWorkerClient/sync';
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
}) {
  const speech = input.speech;
  if (!speech) throw new Error('Voice requires an injected speech service.');
  return {
    supportsLive: false,
    liveSignInHint: '',
    spoolDirectory: '',
    clientFactory: (options: VoiceWorkerClientOptions) =>
      new EdgeVoiceCaptureClient(options, input.media, speech.transcription, speech.roleSignal),
    synthesizer: speech.narration,
    readiness: () => ({ configured: true, transcription: true, engine: 'workers-ai', mode: 'legacy' as const }),
  };
}
