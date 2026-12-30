import type { PoConfig } from '@agimon-ai/po-config';
import { resolveVoiceConfig } from '@agimon-ai/po-config';

import { ManualTranscriptionError } from '../../dataTypes/ManualTranscriptionError';
import type { IManualTranscriptionConfigLoader } from '../../types/manualTranscription';

export class ManualTranscriptionConfigLoader implements IManualTranscriptionConfigLoader {
  public constructor(private readonly snapshot?: () => PoConfig | undefined) {}

  public async load() {
    const voice = this.snapshot?.()?.voice;
    if (!voice)
      throw new ManualTranscriptionError({ kind: 'unavailable', message: 'Voice transcription is not configured.' });
    return resolveVoiceConfig(voice);
  }
}
