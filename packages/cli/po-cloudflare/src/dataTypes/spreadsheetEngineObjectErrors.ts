import { Data } from 'effect';

export class WorkbookCallFailure extends Data.TaggedError('WorkbookCallFailure')<{ readonly cause: unknown }> {}
