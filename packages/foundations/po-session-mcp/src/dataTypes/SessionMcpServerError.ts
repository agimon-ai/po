import { Data } from 'effect';

export class SessionMcpServerError extends Data.TaggedError('SessionMcpServerError')<{
  readonly cause: unknown;
}> {}
