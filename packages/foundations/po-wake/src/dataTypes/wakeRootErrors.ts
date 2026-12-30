import { Data } from 'effect';

export class WakeOperationError extends Data.TaggedError('WakeOperationError')<{ cause: unknown }> {}
