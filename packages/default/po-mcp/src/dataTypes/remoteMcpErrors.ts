import { Data } from 'effect';

export class RemoteMcpOperationError extends Data.TaggedError('RemoteMcpOperationError')<{ readonly cause: unknown }> {}
