import { Data } from 'effect';

export class StaleEvaluatorSettingsError extends Data.TaggedError('StaleEvaluatorSettingsError')<{
  readonly message: string;
}> {}
