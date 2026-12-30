import { Data } from 'effect';

export class ArtifactAccessError extends Data.Error<{
  readonly message: string;
  readonly status: 400 | 403 | 404 | 409 | 412 | 413 | 429 | 503;
  /** Structured error codes for client UI branching without parsing messages. */
  readonly code?: 'folder' | 'remote_off' | 'quota_exceeded';
}> {
  readonly _tag: 'ArtifactAccessError' | 'SpaceWriteError' = 'ArtifactAccessError';
  override get name(): string {
    return this._tag;
  }
}
