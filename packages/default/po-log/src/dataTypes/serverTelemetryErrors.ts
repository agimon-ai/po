import { Data } from 'effect';

export class TelemetryOperationError extends Data.TaggedError('TelemetryOperationError')<{ readonly cause: unknown }> {}
