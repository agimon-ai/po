import { Data } from 'effect';

export class IntelligenceTelemetryError extends Data.TaggedError('IntelligenceTelemetryError')<{
  readonly cause: unknown;
}> {}
