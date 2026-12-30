import { Data } from 'effect';

export class ExternalDecisionConflict extends Data.TaggedError('ExternalDecisionConflict')<{}> {}
