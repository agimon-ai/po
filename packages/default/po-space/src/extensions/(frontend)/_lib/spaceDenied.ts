import { SpaceApiError, SpaceDenied, type SpaceApiErrorCode } from '../../../dataTypes/spaceApiErrors';
import type { SpaceListing } from '../../../types/space';
export function isReadOnlyError(error: unknown): boolean {
  return error instanceof SpaceApiError && error.code === 'read_only';
}

/**
 * The error for a failed space read: a refusal is marked, anything else stays retryable. 403 is a teammate the
 * computer knows; 401 is a device its team cannot name, which only signing in or pairing again changes.
 * A 403 with `{ code: 'read-only' }` preserves read-only semantics separately from full access refusal.
 * The server's words can name local paths, so only the translated fallback is kept.
 */
export function spaceFailure(result: { status: number; data?: unknown; code?: string }, fallback: string): Error {
  const bodyCode =
    result.code ??
    (result.data &&
    typeof result.data === 'object' &&
    'code' in result.data &&
    typeof (result.data as { code?: unknown }).code === 'string'
      ? (result.data as { code: string }).code
      : undefined);
  if (result.status === 403 && (bodyCode === 'read-only' || bodyCode === 'read_only')) {
    return new SpaceApiError({ message: fallback, status: 403, code: 'read_only' });
  }
  if (result.status === 403 || result.status === 401)
    return new SpaceDenied({ message: fallback, status: result.status });
  const code: SpaceApiErrorCode =
    result.status === 404
      ? 'not_found'
      : result.status === 409
        ? 'conflict'
        : result.status === 413
          ? 'too_large'
          : 'unknown';
  return new SpaceApiError({ message: fallback, status: result.status, code });
}

/** A listing that answered but could not read its folder: the same path-free fallback replaces the server's words. */
export function safeListing(listing: SpaceListing, fallback: string): SpaceListing {
  return listing.error ? { ...listing, error: fallback } : listing;
}
