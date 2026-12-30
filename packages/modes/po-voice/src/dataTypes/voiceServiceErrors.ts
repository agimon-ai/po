import { Data } from 'effect';

import type { VoiceOwnershipConflict } from '../types/clientMedia';

export class VoiceMediaRequestError extends Data.TaggedError('VoiceMediaRequestError')<{
  readonly message: string;
  readonly status: number;
}> {}

export class RealtimeCallError extends Data.TaggedError('RealtimeCallError')<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

export class ModelFailure extends Data.TaggedError('ModelFailure')<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

export class VoiceProcessError extends Data.TaggedError('VoiceProcessError')<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

export class LiveVoiceError extends Data.TaggedError('LiveVoiceError')<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

export class TranscriptionCancelled extends Data.TaggedError('TranscriptionCancelled')<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

export class VoiceOwnershipError extends Data.TaggedError('VoiceOwnershipError')<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

/** Read only a bounded prefix, even when a failed endpoint streams an enormous body. */
export class OwnershipChannelError extends Data.TaggedError('OwnershipChannelError')<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

export class VoiceDeliveryError extends Data.TaggedError('VoiceDeliveryError')<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

export class VoiceControlError extends Data.TaggedError('VoiceControlError')<{
  readonly message: string;
  readonly cause?: unknown;
  readonly conflict?: VoiceOwnershipConflict;
}> {}

export class VoiceRecordingError extends Data.TaggedError('VoiceRecordingError')<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

export class AutoCaptureError extends Data.TaggedError('AutoCaptureError')<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

export class WorkerStartupError extends Data.TaggedError('WorkerStartupError')<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

export class WorkerMediaError extends Data.TaggedError('WorkerMediaError')<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

export class WorkerDrainError extends Data.TaggedError('WorkerDrainError')<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

export class VoiceRelayFailure extends Data.TaggedError('VoiceRelayFailure')<{ readonly cause: unknown }> {}
