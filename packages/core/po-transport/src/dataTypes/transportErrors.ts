import { Schema } from 'effect';

/** A link message that is not a JSON array tagged by a string. */
export class WireDecodeError extends Schema.TaggedError<WireDecodeError, { readonly brand: unique symbol }>()(
  'WireDecodeError',
  {
    message: Schema.String,
  },
) {}

/** A connection that ran more calls at once than INBOUND_LIMIT. */
export class LinkOverflowError extends Schema.TaggedError<LinkOverflowError, { readonly brand: unique symbol }>()(
  'LinkOverflowError',
  {
    message: Schema.String,
  },
) {}

export class ProtocolDispatchFailure extends Schema.TaggedError<
  ProtocolDispatchFailure,
  { readonly brand: unique symbol }
>()('ProtocolDispatchFailure', {
  cause: Schema.Unknown,
}) {}
