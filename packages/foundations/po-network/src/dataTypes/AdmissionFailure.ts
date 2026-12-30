import { Data } from 'effect';

export class AdmissionFailure extends Data.TaggedError('AdmissionFailure')<{ cause: unknown }> {}
