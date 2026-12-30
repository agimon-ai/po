import { Data } from 'effect';

export class DiNodeUnavailable extends Data.TaggedError('DiNodeUnavailable')<{ readonly id: string }> {}
