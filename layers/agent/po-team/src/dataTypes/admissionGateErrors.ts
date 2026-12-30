import { Data } from 'effect';

export class AdmissionTimeout extends Data.TaggedError('AdmissionTimeout')<{ message: string }> {}
