import type { PoConfig } from '@agimon-ai/po-config';
import type { FileSystem } from '@agimon-ai/po-core/platform';

import type { IManualTranscriptionService } from '../../types/manualTranscription';
import { SystemClock } from '../clock';
import { FfmpegEncodedAudioDecoder } from '../encodedAudio/sync';
import {
  ExecutableResolver,
  SessionProcessSpawner,
  TemporaryWorkspace,
  type VoiceInfrastructureRuntime,
} from '../infrastructure';
import { ManualTranscriptionService } from '../manualTranscription';
import { ManualTranscriptionConfigLoader } from '../manualTranscriptionConfig';
import {
  MlxWhisperAdapter,
  OpenAiWhisperAdapter,
  TranscriberRegistry,
  WhisperCppAdapter,
  type WhisperRuntime,
} from '../whisper';

export function defaultTranscription(
  _projectRoot: string,
  _homeDirectory: string | undefined,
  fileSystem: FileSystem | undefined,
  environment?: Readonly<Record<string, string | undefined>>,
  load?: () => PoConfig | undefined,
  whisperRuntime?: WhisperRuntime,
  infrastructureRuntime?: VoiceInfrastructureRuntime,
): IManualTranscriptionService {
  if (!fileSystem) throw new Error('Voice transcription requires the host filesystem.');
  const executables = new ExecutableResolver(environment?.PATH ?? '', infrastructureRuntime?.spoolFiles);
  const spawner = new SessionProcessSpawner(environment, infrastructureRuntime?.spawnExtendedProcess);
  return new ManualTranscriptionService(
    new ManualTranscriptionConfigLoader(load),
    new FfmpegEncodedAudioDecoder(executables, spawner, fileSystem),
    new TranscriberRegistry(
      new WhisperCppAdapter(executables, spawner, whisperRuntime),
      new OpenAiWhisperAdapter(executables, spawner, whisperRuntime),
      new MlxWhisperAdapter(executables, spawner, whisperRuntime),
    ),
    new TemporaryWorkspace(infrastructureRuntime?.spoolFiles),
    new SystemClock(),
  );
}
