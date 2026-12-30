import { Data } from 'effect';

/** A write with `onlyNew` found its target already there: another writer sharing the store got it first. */
export class DestinationTaken extends Data.TaggedError('DestinationTaken')<{ readonly target: string }> {
  override get message(): string {
    return `${this.target} already exists`;
  }
}

export class TxAbort extends Data.TaggedError('TxAbort')<{
  readonly code: 'not_found' | 'not_directory' | 'invalid';
  readonly message: string;
  readonly at: string;
}> {}
