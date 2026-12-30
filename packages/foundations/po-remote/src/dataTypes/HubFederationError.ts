import { Data } from 'effect';

export class HubFederationError extends Data.TaggedError('HubFederationError')<{
  readonly cause: unknown;
}> {}
