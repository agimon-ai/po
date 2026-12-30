import { Data } from 'effect';

/** A failed read that keeps what the session answered, so the preview can say why without parsing words. */
export class ArtifactReadError extends Data.TaggedError('ArtifactReadError')<{
  readonly message: string;
  readonly status: number;
  readonly code?: string;
}> {}
