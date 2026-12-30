import { Data } from 'effect';

export class PrivateRelayFailure extends Data.TaggedError('PrivateRelayFailure')<{
  message: string;
  cause: Error;
  code?: string;
}> {}
