import { sessionApiPath } from '@agimon-ai/po-core/web';
import { rangedFileBlob } from '@agimon-ai/po-web-components/text';
import { browserTransport } from '@agimon-ai/po-web-security/browser';

import { sessionAssetError } from '../../dataTypes/sessionAssetError';
import {
  MAX_RANGED_SESSION_FILE_BYTES,
  MAX_SESSION_FILE_BYTES,
  sessionAttachmentUrl,
  sessionFileUrl,
} from '../../types/media';
import { cacheParticipantAvatar } from './participantAvatarCache';

export interface SessionAsset {
  url: string;
  contentType: string;
  dispose(): void;
}

/**
 * Fetches a session file, explicit artifact or Space reference through the sealed channel and owns its short-lived
 * browser URL. A file refused whole (413) is read in ranges; failures are a `SessionAssetError` naming why.
 */
export async function loadSessionAsset(sessionId: string, relativePath: string): Promise<SessionAsset> {
  const url = sessionFileUrl(sessionId, relativePath);
  const preview = /^@?artifact:(?!host\/).+\.(?:png|jpe?g|webp|bmp|gif|avif)$/isu.test(relativePath);
  return loadSealedAsset(preview ? `${url}&preview=image` : url);
}

/** Reads back an uploaded composer attachment; a 404 means it has expired (kept for 7 days). */
export async function loadSessionAttachment(sessionId: string, storedPath: string): Promise<SessionAsset> {
  return loadSealedAsset(sessionAttachmentUrl(sessionId, storedPath), 'attachment');
}

async function sealedFetch(url: string, init: RequestInit, what: string): Promise<Response> {
  try {
    return await browserTransport.fetch(url, init);
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') throw error;
    throw Object.assign(sessionAssetError(url, undefined, what), { cause: error });
  }
}

async function loadSealedAsset(target: string, what = 'session file'): Promise<SessionAsset> {
  const init: RequestInit = { cache: 'no-store', credentials: 'same-origin' };
  const response = await sealedFetch(target, init, what);
  let blob: Blob;
  let contentType = response.headers.get('content-type') ?? '';
  if (response.ok) blob = await response.blob();
  else if (response.status === 413) {
    blob = await rangedFileBlob(
      async (headers) => {
        const part = await sealedFetch(target, { ...init, headers }, what);
        if (!part.ok) throw sessionAssetError(target, part.status, what);
        return part;
      },
      MAX_SESSION_FILE_BYTES,
      MAX_RANGED_SESSION_FILE_BYTES,
      new AbortController().signal,
    );
    contentType = blob.type;
  } else throw sessionAssetError(target, response.status, what);

  const url = URL.createObjectURL(blob);
  let disposed = false;
  return {
    url,
    contentType: (contentType || blob.type).split(';', 1)[0]?.toLowerCase() ?? '',
    dispose() {
      if (disposed) return;
      disposed = true;
      URL.revokeObjectURL(url);
    },
  };
}

/**
 * Participant pictures never use a raw URL, including on a sealed remote host. Rows share one load per person; each
 * caller still owns its own object URL.
 */
export async function loadParticipantAvatar(sessionId: string, profileId: string): Promise<SessionAsset | null> {
  const picture = await cacheParticipantAvatar(sessionId, profileId, async () => {
    const response = await browserTransport.fetch(
      `${sessionApiPath(sessionId)}/plugins/profile/person/${encodeURIComponent(profileId)}/avatar`,
      { cache: 'no-store', credentials: 'same-origin' },
    );
    if (response.status === 404) return null;
    if (!response.ok) throw new Error(`The participant avatar could not be loaded (${String(response.status)}).`);
    const contentType = (response.headers.get('content-type') ?? '').split(';', 1)[0]?.toLowerCase() ?? '';
    if (!['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(contentType)) return null;
    return { blob: await response.blob(), contentType };
  });
  if (!picture) return null;
  const url = URL.createObjectURL(picture.blob);
  let disposed = false;
  return {
    url,
    contentType: picture.contentType,
    dispose() {
      if (!disposed) URL.revokeObjectURL(url);
      disposed = true;
    },
  };
}

/**
 * A participant's current name, for a journalled input recorded without one (a hosted account name is never journalled).
 * Shares the avatar cache under its own key, so rows showing one person ask once.
 */
export function loadParticipantName(sessionId: string, profileId: string): Promise<string | null> {
  return cacheParticipantAvatar(sessionId, `${profileId}#name`, async () => {
    const response = await browserTransport.fetch(
      `${sessionApiPath(sessionId)}/plugins/profile/person/${encodeURIComponent(profileId)}`,
      { cache: 'no-store', credentials: 'same-origin' },
    );
    if (response.status === 404) return null;
    if (!response.ok) throw new Error(`The participant name could not be loaded (${String(response.status)}).`);
    const { name } = (await response.json()) as { name?: unknown };
    return typeof name === 'string' && name.trim() ? name.trim() : null;
  });
}

export interface StoredSessionAttachment {
  path: string;
  mimeType: string;
  size: number;
}

/** Stores one composer file on the host through the sealed HTTP channel, so a tool can be handed its path. */
export async function uploadSessionAttachment(sessionId: string, file: File): Promise<StoredSessionAttachment> {
  const response = await browserTransport.fetch(
    `${sessionApiPath(sessionId)}/attachments?name=${encodeURIComponent(file.name)}`,
    {
      method: 'POST',
      body: file,
      credentials: 'same-origin',
      headers: { 'content-type': file.type || 'application/octet-stream' },
    },
  );
  if (!response.ok) throw new Error(`The attachment could not be uploaded (${String(response.status)}).`);
  const { path, mimeType, size } = (await response.json()) as StoredSessionAttachment;
  return { path, mimeType, size };
}
