import { Data } from 'effect';

export class BackgroundWorkProvideError extends Data.TaggedError('BackgroundWorkProvideError')<{
  readonly cause: unknown;
}> {}

export class ChildReportSweepError extends Data.TaggedError('ChildReportSweepError')<{ readonly cause: unknown }> {}

export class TouchpointOutcomeError extends Data.TaggedError('TouchpointOutcomeError')<{ readonly cause: unknown }> {}
