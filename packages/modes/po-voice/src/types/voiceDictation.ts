export const VOICE_DICTATION_TYPE = 'voice_dictation';

export interface VoiceDictation {
  readonly id: string;
  readonly seq: number;
  readonly registrationGeneration: number;
  readonly text: string;
}

export interface VoiceDictationAck {
  readonly id: string;
  readonly registrationGeneration: number;
  /** False when the composer could not accept the text. */
  readonly delivered?: boolean;
}

export type VoiceDictationResult =
  | { delivered: true }
  | {
      delivered: false;
      reason:
        | 'dictation_delivery_busy'
        | 'dictation_delivery_failed'
        | 'registration_rotated'
        | 'takeover'
        | 'composer_unmounted'
        | 'dictation_ack_timeout'
        | 'retired';
    };
