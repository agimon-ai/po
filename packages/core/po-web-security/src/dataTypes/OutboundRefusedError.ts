import { Data } from 'effect';

/** Thrown for a destination or response the policy refuses. The message names the rule, never a credential. */
export class OutboundRefusedError extends Data.TaggedError('OutboundRefusedError')<{
  readonly message: string;
}> {}
