import { Data } from 'effect';

export class EditFailed extends Data.TaggedError('EditFailed')<{ readonly cause: unknown }> {}

export class EditRejected extends Data.TaggedError('EditRejected')<{
  readonly message: string;
  readonly reason: 'stale_hash' | 'file_changed' | 'too_large' | 'line_endings';
  readonly cause?: unknown;
}> {}

export class EditMissing extends Data.TaggedError('EditMissing')<{
  readonly message: string;
  readonly cause: unknown;
  readonly code: 'ENOENT';
}> {}
