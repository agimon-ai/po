import { Data } from 'effect';

export class ProjectionInputsUnavailable extends Data.TaggedError('ProjectionInputsUnavailable')<{ cause: unknown }> {}
