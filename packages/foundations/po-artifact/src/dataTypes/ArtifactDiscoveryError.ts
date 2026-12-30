import { Data } from 'effect';

export class ArtifactDiscoveryError extends Data.TaggedError('ArtifactDiscoveryError')<{
  readonly cause: unknown;
}> {}
