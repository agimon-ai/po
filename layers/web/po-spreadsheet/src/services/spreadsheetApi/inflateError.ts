import { InflateFailure, InflateLimitExceeded } from '../../dataTypes/inflateErrors';
/** A RangeError means the inflater hit its output cap; anything else means the part is unreadable. */
export const inflateError = (cause: unknown) =>
  cause instanceof RangeError ? new InflateLimitExceeded({ cause }) : new InflateFailure({ cause });
