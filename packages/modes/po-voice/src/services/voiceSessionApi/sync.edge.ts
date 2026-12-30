import type { PoConfig } from '@agimon-ai/po-config';
import type { FileSystem } from '@agimon-ai/po-core/platform';

import type { IManualTranscriptionService } from '../../types/manualTranscription';
import type { VoiceInfrastructureRuntime } from '../infrastructure';
import type { WhisperRuntime } from '../whisper';

export function defaultTranscription(
  _projectRoot: string,
  _homeDirectory: string | undefined,
  _fileSystem: FileSystem | undefined,
  _environment?: Readonly<Record<string, string | undefined>>,
  _load?: () => PoConfig | undefined,
  _whisperRuntime?: WhisperRuntime,
  _infrastructureRuntime?: VoiceInfrastructureRuntime,
): IManualTranscriptionService {
  throw new Error('Voice requires the host speech service at construction.');
}
