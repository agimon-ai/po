import { Data } from 'effect';

export class ScanFailure extends Data.TaggedError('ScanFailure')<{ cause: unknown }> {}
