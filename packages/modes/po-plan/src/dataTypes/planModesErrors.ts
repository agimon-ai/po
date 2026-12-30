import { Data } from 'effect';

/** A refusal the caller can show as is. `status` is the HTTP answer for the Settings API. */
export class PlanModesError extends Data.TaggedError('PlanModesError')<{
  readonly message: string;
  readonly status: 400 | 403 | 404 | 503;
}> {}
