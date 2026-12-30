import { Data } from 'effect';

export class SessionMcpConversationError extends Data.TaggedError('SessionMcpConversationError')<{
  readonly code: string;
  readonly message: string;
  readonly bindingId?: string;
}> {}
