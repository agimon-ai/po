import { Data } from 'effect';

export class TaskPersistenceError extends Data.TaggedError('TaskPersistenceError')<{ readonly cause: Error }> {}

/** Parsed JSON that is valid but not a task document, kept apart from I/O failures so only bad content is quarantined. */
export class CorruptStoreError extends Data.TaggedError('CorruptStoreError')<{
  readonly message: string;
}> {}
