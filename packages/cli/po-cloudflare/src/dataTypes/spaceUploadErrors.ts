import { Data } from 'effect';

export class SpaceUploadError extends Data.Error<{
  readonly status: number;
  readonly message: string;
}> {
  readonly _tag: 'SpaceUploadError' | 'R2PutConflict' = 'SpaceUploadError';
  override get name(): string {
    return this._tag;
  }
}

/** Only a definitive R2 conditional PUT rejection, not an ambiguous stream failure. */
export class R2PutConflict extends SpaceUploadError {
  override readonly _tag = 'R2PutConflict' as const;
}
