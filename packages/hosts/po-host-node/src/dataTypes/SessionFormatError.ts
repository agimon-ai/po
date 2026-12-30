import { Data } from 'effect';

export class SessionFormatError extends Data.TaggedError('SessionFormatError')<{
  readonly message: string;
}> {
  readonly code = 'PO_SESSION_FORMAT_INCOMPATIBLE';
}
