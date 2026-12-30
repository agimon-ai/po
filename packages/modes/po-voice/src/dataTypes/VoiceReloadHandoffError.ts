import { Data } from 'effect';

export class VoiceReloadHandoffError extends Data.TaggedError('VoiceReloadHandoffError')<{
  readonly message: string;
}> {}
