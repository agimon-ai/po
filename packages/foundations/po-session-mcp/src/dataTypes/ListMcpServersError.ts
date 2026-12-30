import { Data } from 'effect';

export class ListMcpServersError extends Data.TaggedError('ListMcpServersError')<{ readonly cause: unknown }> {}
