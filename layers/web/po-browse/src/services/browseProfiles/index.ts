import { poApiCallerFrom } from '@agimon-ai/po-core/packageApi';
import { Cause, Effect } from 'effect';

import { MANAGED_BROWSER_NAME } from '../../constants/browse';
import { BROWSE_PROFILES_PATH } from '../../constants/poBrowse';
import type { BrowserProfileSummary } from '../../types/browserProfiles';
import { runProvider } from '../browse';
import type { BrowseProfileStore } from './type';

/** The store's errors a person can act on, in their words. Anything else stays generic. */
const KNOWN_ERRORS: Readonly<Record<string, { status: number; error: string }>> = {
  'Invalid browser profile name': { status: 400, error: 'That is not a browser profile name.' },
  'Browser profile is busy': { status: 409, error: 'This profile is open in a browser. Close it, then delete it.' },
  'Cannot delete an active browser profile': {
    status: 409,
    error: 'This profile is open in a browser. Close it, then delete it.',
  },
};

function failure(error: unknown, fallback: string): Response {
  const message = error instanceof Error ? error.message : '';
  if (message.endsWith('not found')) return Response.json({ error: 'This profile no longer exists.' }, { status: 404 });
  const known = KNOWN_ERRORS[message];
  return Response.json({ error: known?.error ?? fallback }, { status: known?.status ?? 500 });
}

/**
 * The Browser profiles settings page's routes, relative to the mount: `GET /profiles` lists,
 * `DELETE /profiles/:name` removes one profile with its saved sign-ins. Other paths answer undefined.
 */
export async function serveBrowseProfiles(store: BrowseProfileStore, request: Request): Promise<Response | undefined> {
  const { pathname } = new URL(request.url);
  if (pathname === BROWSE_PROFILES_PATH) {
    if (request.method !== 'GET') return new Response(null, { status: 405, headers: { allow: 'GET' } });
    try {
      const profiles: BrowserProfileSummary[] = (
        await runProvider(
          Effect.tryPromise({ try: () => store.list(), catch: (cause) => new Cause.UnknownError(cause) }),
          request.signal,
        )
      )
        .filter(({ name }) => !MANAGED_BROWSER_NAME.test(name))
        .map(({ name, createdAt, updatedAt, lastUsedAt }) => ({
          name,
          createdAt,
          updatedAt,
          ...(lastUsedAt === undefined ? {} : { lastUsedAt }),
        }))
        .sort((left, right) => left.name.localeCompare(right.name));
      return Response.json({ profiles });
    } catch (error) {
      return failure(error, 'Po could not read your browser profiles.');
    }
  }
  if (!pathname.startsWith(`${BROWSE_PROFILES_PATH}/`)) return undefined;
  if (request.method !== 'DELETE') return new Response(null, { status: 405, headers: { allow: 'DELETE' } });
  // Core stamps every request; a remote delete needs a passkey step-up the remote gate verified.
  const caller = poApiCallerFrom(request.headers);
  if (caller?.locality !== 'local' && caller?.stepUp !== 'verified')
    return Response.json({ error: 'Confirm with your passkey to delete this profile.' }, { status: 403 });
  try {
    // The store validates the name, so a decoded `..` or slash never reaches the filesystem.
    const name = decodeURIComponent(pathname.slice(BROWSE_PROFILES_PATH.length + 1));
    if (MANAGED_BROWSER_NAME.test(name.trim())) return Response.json({ error: 'Managed profile.' }, { status: 403 });
    await runProvider(
      Effect.tryPromise({ try: () => store.delete(name), catch: (cause) => new Cause.UnknownError(cause) }),
      request.signal,
    );
    return Response.json({ ok: true });
  } catch (error) {
    if (error instanceof URIError) return failure(new Error('Invalid browser profile name'), '');
    return failure(error, 'Po could not delete this profile.');
  }
}
