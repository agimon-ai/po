import { Data } from 'effect';

export class BudgetExceeded extends Data.TaggedError('BudgetExceeded')<{
  readonly message: string;
}> {}
