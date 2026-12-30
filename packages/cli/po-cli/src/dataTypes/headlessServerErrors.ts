import { Data } from 'effect';

export class RequestFailure extends Data.TaggedError('RequestFailure')<{ readonly cause: unknown }> {}

export class RequestBodyTooLargeError extends Data.TaggedError('RequestBodyTooLargeError')<{}> {
  override get message(): string {
    return 'Request body is too large.';
  }
}
