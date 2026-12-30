import { Data } from 'effect';

export class BrokerLockLostError extends Data.TaggedError('BrokerLockLostError')<{
  readonly message: string;
}> {
  readonly status = 409;
}
