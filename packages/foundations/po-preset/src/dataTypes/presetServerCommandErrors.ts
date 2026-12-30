import { Data } from 'effect';

export class PresetPreparationFailure extends Data.TaggedError('PresetPreparationFailure')<{ cause: unknown }> {}
