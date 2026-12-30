import { Data } from 'effect';

export class RelayLinkRefusal extends Data.TaggedError('RelayLinkRefusal')<{
  readonly status: number;
  readonly message: string;
  readonly cause?: unknown;
}> {}

export class GlobalTierRefusal extends Data.TaggedError('GlobalTierRefusal')<{
  readonly status: number;
  readonly message: string;
}> {}

export class RosterRefusal extends Data.TaggedError('RosterRefusal')<{
  readonly status: number;
  readonly message: string;
  readonly cause?: unknown;
}> {}

export class IdentityRefusal extends Data.TaggedError('IdentityRefusal')<{
  readonly status: number;
  readonly message: string;
}> {}
