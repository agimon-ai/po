/**
 * The one request capability a native composition holds.
 *
 * The phone has no `sealedTransport` a composition could import: its sealed
 * channel and Face ID step-up live in the app shell, and the shell lets a
 * composition import only a fixed module list. So the shell binds its
 * transport here, and the generated native client calls through this.
 *
 * Bounded on purpose. A composition reaches package and host APIs under
 * `/api`, and nothing else: not another origin, not the remote gateway that
 * pairs and revokes devices, and not a dot segment that a server would resolve
 * into a scope the caller never named.
 */

import type { ApiTransport } from '../apiClient';

const API_ROOT = 'api';
/** Pairing, device trust and the sealed gateway. Device credentials, not a package API. */
const REMOTE_SEGMENT = 'remote';

let bound: ApiTransport | undefined;

/** The shell binds its sealed, step-up aware transport once it has one. Host-only: not exported to compositions. */
export function bindNativeApiTransport(transport: ApiTransport | undefined): void {
  bound = transport;
}

function decoded(segment: string): string | undefined {
  try {
    return decodeURIComponent(segment);
  } catch {
    return undefined;
  }
}

/** A root-relative `/api` target that stays inside the API tree it names. */
export function isNativeApiTarget(input: string): boolean {
  // oxlint-disable-next-line no-control-regex -- Reject control bytes at the capability boundary.
  if (/[\\#\u0000-\u0020\u007f]/u.test(input)) return false;
  const queryAt = input.indexOf('?');
  const path = queryAt === -1 ? input : input.slice(0, queryAt);
  const segments = path.split('/');
  if (segments[0] !== '' || segments[1] !== API_ROOT) return false;
  // Decode before checking path structure, including separators hidden inside a segment.
  const below = segments.slice(2).flatMap((segment) => decoded(segment)?.split('/') ?? ['']);
  if (
    below.some(
      (segment) =>
        // oxlint-disable-next-line no-control-regex -- Encoded control bytes and backslashes are unsafe too.
        segment === '' || segment === '.' || segment === '..' || /[\\\u0000-\u001f\u007f]/u.test(segment),
    )
  )
    return false;
  return below[0] !== REMOTE_SEGMENT;
}

/** What a generated native client sends through. Refuses an unbound shell or a target outside `/api`. */
export const nativeApiTransport: ApiTransport = (input, init) => {
  if (!isNativeApiTarget(input)) return Promise.reject(new Error(`'${input}' is not a Po API route.`));
  if (bound === undefined) return Promise.reject(new Error('Po on your computer is not connected.'));
  return bound(input, init);
};
