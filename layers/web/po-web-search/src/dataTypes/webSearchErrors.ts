import { Data } from 'effect';

/** The host offers no web search client. */
export class WebSearchUnavailableError extends Data.TaggedError('WebSearchUnavailableError')<{
  readonly message: string;
}> {}

export class ChatgptWebSearchError extends Data.TaggedError('ChatgptWebSearchError')<{
  readonly message: string;
}> {}

export class InvalidWebSearchAccess extends Data.TaggedError('InvalidWebSearchAccess')<{ message: string }> {}
