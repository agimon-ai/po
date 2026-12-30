import { z } from 'zod';

const STEP_TIMEOUT_MAX_RETRIES = 2;
const STEP_TIMEOUT_RETRIES_LIMIT = 10;
const MINUTE_IN_MS = 60_000;
const MAX_TIMEOUT_DELAY_MS = 2_147_483_647;
const MAX_STEP_TIMEOUT_MINUTES = Math.floor(MAX_TIMEOUT_DELAY_MS / MINUTE_IN_MS);

export const StepTimeoutMinutesSchema = z.number().positive().finite().max(MAX_STEP_TIMEOUT_MINUTES);
export const StepTimeoutRetriesSchema = z
  .number()
  .int()
  .min(0)
  .max(STEP_TIMEOUT_RETRIES_LIMIT)
  .default(STEP_TIMEOUT_MAX_RETRIES);
