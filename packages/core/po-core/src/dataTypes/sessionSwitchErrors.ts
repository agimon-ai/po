import { Data } from 'effect';

export class SwitchFailure extends Data.TaggedError('SwitchFailure')<{ cause: unknown }> {}
