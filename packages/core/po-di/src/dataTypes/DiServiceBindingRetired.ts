import { Data } from 'effect';

/** Raised when execution demand or a late acquisition encounters a retired or superseded binding. */
export class DiServiceBindingRetired extends Data.TaggedError('DiServiceBindingRetired')<{
  readonly generationId?: number;
  readonly incarnation?: symbol;
  readonly reason: 'retired' | 'superseded';
}> {}
