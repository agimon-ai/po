import { Data } from 'effect';

export class GuidanceParseError extends Data.TaggedError('GuidanceParseError')<{}> {}
