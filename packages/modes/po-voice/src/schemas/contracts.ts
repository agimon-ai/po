import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';

import type { ClientNarrationSynthesizer } from '../services/clientMedia';
import type { GlobalLiveHostVoice } from '../services/globalLiveCompanion/type';
import type { IManualTranscriptionService } from '../types/manualTranscription';

export interface VoiceSpeech {
  /** The current role epoch, aborted on fencing and replaced only after clearance. */
  roleSignal?: () => AbortSignal;
  transcription: IManualTranscriptionService;
  narration: ClientNarrationSynthesizer;
}

export const VOICE_SPEECH_CONTRACT = defineServiceContract<VoiceSpeech>()('po/voice-speech', {
  scope: 'session',
  description: 'Transcribe bounded audio and stream or buffer mono 16 kHz PCM narration.',
});

export const VOICE_LIVE_CONTRACT = defineServiceContract<GlobalLiveHostVoice>()('po/voice-live', {
  scope: 'host',
  description: 'Route Live voice requests to the selected agent. Live Desktop requires separate host-owner approval.',
});
