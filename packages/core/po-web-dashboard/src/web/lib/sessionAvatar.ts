import { sessionApiPath } from '@agimon-ai/po-core/web';
import { browserTransport, browserTransportForHost } from '@agimon-ai/po-web-security/browser';

import { splitHostId } from './hostIdentity';

/**
 * Fetches a session's profile avatar through the sealed HTTP channel and returns
 * a browser object URL for it. A plain image URL cannot carry the sealed
 * transport's authentication, so the image is loaded here and handed over ready.
 * The caller owns the URL and revokes it once no card shows it.
 */
export async function loadSessionAvatar(sessionId: string, iconVersion: string, signal?: AbortSignal): Promise<string> {
  const hostId = splitHostId(sessionId)?.hostId;
  const transport = hostId === undefined ? browserTransport : browserTransportForHost(hostId);
  const response = await transport.fetch(`${sessionApiPath(sessionId)}/avatar?v=${encodeURIComponent(iconVersion)}`, {
    credentials: 'same-origin',
    ...(signal === undefined ? {} : { signal }),
  });
  if (!response.ok) throw new Error(`The session avatar could not be loaded (${String(response.status)}).`);
  const blob = await response.blob();
  signal?.throwIfAborted();
  const contentType = (response.headers.get('content-type') || blob.type || '').trim().toLowerCase();
  if (blob.size === 0 || (contentType !== '' && !contentType.startsWith('image/'))) {
    throw new Error(`The session avatar response was not a valid image (${contentType || 'empty'}).`);
  }
  // Do not cache a successful HTTP response until the browser can render it.
  const url = URL.createObjectURL(blob);
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    signal?.throwIfAborted();
    return url;
  } catch (error) {
    URL.revokeObjectURL(url);
    throw error;
  }
}

/** Recheck a name-only live summary without borrowing another session's portrait. */
export async function readSessionIconVersion(
  sessionId: string,
  workspaceId: string,
  profileName: string,
  signal: AbortSignal,
): Promise<string | undefined> {
  const host = splitHostId(sessionId);
  const transport = host ? browserTransportForHost(host.hostId) : browserTransport;
  const response = await transport.fetch(sessionApiPath(sessionId), {
    signal,
    credentials: 'same-origin',
    cache: 'no-store',
  });
  if (!response.ok) return undefined;
  const row: unknown = await response.json();
  if (
    !row ||
    typeof row !== 'object' ||
    !('id' in row) ||
    row.id !== (host?.localId ?? sessionId) ||
    !('workspaceId' in row) ||
    row.workspaceId !== (splitHostId(workspaceId)?.localId ?? workspaceId) ||
    !('profile' in row) ||
    !row.profile ||
    typeof row.profile !== 'object'
  )
    return undefined;
  const profile = row.profile;
  return 'name' in profile &&
    profile.name === profileName &&
    'iconVersion' in profile &&
    typeof profile.iconVersion === 'string' &&
    profile.iconVersion
    ? profile.iconVersion
    : undefined;
}
