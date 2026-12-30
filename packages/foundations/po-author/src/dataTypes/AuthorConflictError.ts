import { Data } from 'effect';

/** The file changed on disk since this view loaded it; the caller offers Reload from disk and Copy my edits. */
export class AuthorConflictError extends Data.TaggedError('AuthorConflictError')<{
  readonly path: string;
}> {
  override get message(): string {
    return 'This file changed elsewhere. Keep your edits and reopen it before saving.';
  }
}
