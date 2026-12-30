import { Data } from 'effect';

export class OversizedBody extends Data.TaggedError('OversizedBody')<{}> {}
