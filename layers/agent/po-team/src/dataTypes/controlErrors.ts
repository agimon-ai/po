import { Data } from 'effect';

export class Refusal extends Data.TaggedError('Refusal')<{
  readonly message: string;
}> {}
