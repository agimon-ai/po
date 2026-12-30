import { Data } from 'effect';

export class RenderImageSessionError extends Data.TaggedError('RenderImageSessionError')<{
  readonly message: string;
}> {}
