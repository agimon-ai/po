import { Data } from 'effect';

export class McpSessionMountError extends Data.TaggedError('McpSessionMountError')<{ readonly cause: unknown }> {}
