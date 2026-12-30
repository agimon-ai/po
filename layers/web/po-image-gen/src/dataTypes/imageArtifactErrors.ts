import { Data } from 'effect';

export class ImageArtifactError extends Data.TaggedError('ImageArtifactError')<{
  readonly message: string;
}> {}
