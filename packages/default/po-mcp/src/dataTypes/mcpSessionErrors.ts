import { Data } from 'effect';

/** Carries a detached startup failure through the invocation so the original error can be rethrown. */
export class McpSessionStartupError extends Data.TaggedError('McpSessionStartupError')<{ readonly cause: unknown }> {}
