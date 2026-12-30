import { Data } from 'effect';

export class PrivateTransport extends Data.TaggedError('PrivateTransport')<{
  readonly message: string;
}> {}
