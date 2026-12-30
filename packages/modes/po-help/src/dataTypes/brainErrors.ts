import { Data } from 'effect';

/** A stale revision or unknown id: the caller's view is out of date, not the host broken. */
export class BrainPromptConflict extends Data.TaggedError('BrainPromptConflict')<{ readonly message: string }> {}
/** Malformed caller input, answered the same way in code mode and over HTTP. */
export class BrainInputError extends Data.TaggedError('BrainInputError')<{ readonly message: string }> {}
/** Canonical node not found on the current revision. */
export class BrainNotFoundError extends Data.TaggedError('BrainNotFoundError')<{ readonly message: string }> {}
