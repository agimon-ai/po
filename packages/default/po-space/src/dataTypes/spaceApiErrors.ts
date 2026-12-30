import { Data } from 'effect';

export type SpaceApiErrorCode =
  | 'exists'
  | 'conflict'
  | 'not_found'
  | 'too_large'
  | 'invalid_utf8'
  | 'read_only'
  | 'denied'
  | 'unknown';

export class SpaceApiError extends Data.Error<{
  readonly message: string;
  readonly status: number;
  readonly code: SpaceApiErrorCode;
}> {
  readonly _tag: 'SpaceApiError' | 'SpaceDenied' = 'SpaceApiError';
  override get name(): string {
    return this._tag;
  }
}

/** The computer said this person may not see its space. Asking again changes nothing, so a poller stops. */
export class SpaceDenied extends SpaceApiError {
  override readonly _tag = 'SpaceDenied' as const;
  constructor(props: { readonly message: string; readonly status?: number }) {
    super({ message: props.message, status: props.status ?? 403, code: 'denied' });
  }
}
