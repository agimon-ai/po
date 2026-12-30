import { Data } from 'effect';

import type { VoiceToolErrorCode } from '../schemas/voiceTools';

export class VoiceToolError extends Data.TaggedError('VoiceToolError')<{
  readonly code: VoiceToolErrorCode;
  readonly message: string;
  readonly retryable?: boolean;
}> {}
