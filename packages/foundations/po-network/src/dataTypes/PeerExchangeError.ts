import { Data } from 'effect';

export class PeerExchangeError extends Data.TaggedError('PeerExchangeError')<{ cause: unknown }> {}
