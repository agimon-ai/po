import { Data } from 'effect';

export class PromptRequestFailed extends Data.TaggedError('PromptRequestFailed')<{ readonly cause: unknown }> {}

export class PromptStoreIoError extends Data.TaggedError('PromptStoreIoError')<{ readonly cause: unknown }> {}
