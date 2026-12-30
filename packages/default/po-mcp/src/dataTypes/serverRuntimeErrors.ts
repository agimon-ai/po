import { Data } from 'effect';

export class McpOperationError extends Data.TaggedError('McpOperationError')<{ cause: unknown }> {}
