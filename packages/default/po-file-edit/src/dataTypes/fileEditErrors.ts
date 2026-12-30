import { Data } from 'effect';

export class FileEditFailure extends Data.TaggedError('FileEditFailure')<{ readonly cause: unknown }> {}
