import { Schema as S, Effect } from 'effect';

const STEP_TIMEOUT_MAX_RETRIES = 2;
const STEP_TIMEOUT_RETRIES_LIMIT = 10;
const MINUTE_IN_MS = 60_000;
const MAX_TIMEOUT_DELAY_MS = 2_147_483_647;
const MAX_STEP_TIMEOUT_MINUTES = Math.floor(MAX_TIMEOUT_DELAY_MS / MINUTE_IN_MS);

export const StepTimeoutMinutesSchema = S.Finite.check(S.isGreaterThan(0)).check(
  S.isLessThanOrEqualTo(MAX_STEP_TIMEOUT_MINUTES),
);
export const StepTimeoutRetriesSchema = S.Finite.check(S.isInt())
  .check(S.isGreaterThanOrEqualTo(0))
  .check(S.isLessThanOrEqualTo(STEP_TIMEOUT_RETRIES_LIMIT))
  .pipe(S.withDecodingDefault(Effect.sync(() => STEP_TIMEOUT_MAX_RETRIES)));
