import { Cause } from 'effect';

/** Only a single typed failure may enter a legacy rejection classifier. */
export function singleFailure<E>(cause: Cause.Cause<E>): Cause.Fail<E> | undefined {
  const [reason] = cause.reasons;
  return cause.reasons.length === 1 && reason !== undefined && Cause.isFailReason(reason) ? reason : undefined;
}
