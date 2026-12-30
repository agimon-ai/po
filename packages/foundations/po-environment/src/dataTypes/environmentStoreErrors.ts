import { Data } from 'effect';

export type EnvironmentErrorKind = 'invalid' | 'conflict' | 'not-found' | 'refused' | 'unavailable';

/** Every message is written for the person or agent who made the call, and is safe to show. */
export class EnvironmentError extends Data.TaggedError('EnvironmentError')<{
  kind: EnvironmentErrorKind;
  message: string;
}> {
  constructor(kind: EnvironmentErrorKind, message: string) {
    super({ kind, message });
  }
}
