import { Data } from 'effect';

export class RemoteStateReadError extends Data.TaggedError('RemoteStateReadError')<{ cause: unknown }> {}
