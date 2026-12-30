import { Data } from 'effect';

/** A failed hangup must remain observable even when call creation itself rejects. */
export class RealtimeTerminationError extends Data.TaggedError('RealtimeTerminationError')<{
  readonly callId?: string;
}> {
  override get message(): string {
    return 'Live call termination could not be verified.';
  }
}
