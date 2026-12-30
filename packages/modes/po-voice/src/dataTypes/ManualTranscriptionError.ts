import { Data } from 'effect';

import type { ManualTranscriptionErrorKind } from '../types/manualTranscription';

export class ManualTranscriptionError extends Data.TaggedError('ManualTranscriptionError')<{
  readonly kind: ManualTranscriptionErrorKind;
  readonly message: string;
}> {}
