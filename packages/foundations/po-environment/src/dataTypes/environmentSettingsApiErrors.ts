import { Data } from 'effect';

export class BadRequest extends Data.TaggedError('BadRequest')<{ message: string }> {
  constructor(message: string) {
    super({ message });
  }
}
