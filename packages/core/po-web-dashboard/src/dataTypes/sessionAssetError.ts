import { Data } from 'effect';

import { sessionAssetErrorKind, type SessionAssetErrorKind } from '../types/media';

export class SessionAssetError extends Data.TaggedError('SessionAssetError')<{
  readonly kind: SessionAssetErrorKind;
  readonly status: number | undefined;
  readonly message: string;
}> {
  /** Only offline and transport failures offer "Try again". */
  get retryable(): boolean {
    return this.kind === 'offline' || this.kind === 'failed';
  }
}

/** The error for an unsuccessful session asset read; keeps the status in the message for logs. */
export function sessionAssetError(url: string, status: number | undefined, what = 'session file'): SessionAssetError {
  const detail = status === undefined ? 'offline' : String(status);
  return new SessionAssetError({
    kind: sessionAssetErrorKind(url, status),
    status,
    message: `The ${what} could not be loaded (${detail}).`,
  });
}
