import { hostApiPath, sessionApiPath } from '@agimon-ai/po-core/web';
/**
 * How the cockpit previews a file a message mentions: the hub serves it from
 * the session's working directory and the timeline picks the element by
 * kind. Anything not listed here is offered as a plain file link.
 */
export type MediaKind = 'image' | 'video' | 'pdf';

export interface MediaType {
  kind: MediaKind;
  contentType: string;
}

/** Keyed by lower-case extension without the dot. */
export const MEDIA_TYPES: Readonly<Record<string, MediaType>> = {
  avif: { kind: 'image', contentType: 'image/avif' },
  bmp: { kind: 'image', contentType: 'image/bmp' },
  gif: { kind: 'image', contentType: 'image/gif' },
  jpeg: { kind: 'image', contentType: 'image/jpeg' },
  jpg: { kind: 'image', contentType: 'image/jpeg' },
  png: { kind: 'image', contentType: 'image/png' },
  svg: { kind: 'image', contentType: 'image/svg+xml' },
  webp: { kind: 'image', contentType: 'image/webp' },
  m4v: { kind: 'video', contentType: 'video/mp4' },
  mov: { kind: 'video', contentType: 'video/quicktime' },
  mp4: { kind: 'video', contentType: 'video/mp4' },
  webm: { kind: 'video', contentType: 'video/webm' },
  pdf: { kind: 'pdf', contentType: 'application/pdf' },
};

/** The hub refuses to serve a mentioned file past this size. */
export const MAX_SESSION_FILE_BYTES = 25 * 1024 * 1024;
/** A file refused whole (413) is gathered in ranges of at most MAX_SESSION_FILE_BYTES, up to this size. */
export const MAX_RANGED_SESSION_FILE_BYTES = 128 * 1024 * 1024;

/** Session file bytes; paths may be cwd-relative or absolute inside the working directory. */
export const SESSION_FILE_ROUTE = '/api/workspaces/:workspaceId/sessions/:sessionId/file';
export const SESSION_FILE_SHA256_HEADER = 'X-File-SHA256';
export const SESSION_FILE_EXPECTED_SHA256_HEADER = 'X-Expected-SHA256';

/**
 * Explicit artifact references stay on the artifact owner's guarded, session-scoped content route.
 * `space:<id>/<path>` is a po-space file, read from the host. The older `artifact:host/<path>`
 * named the host shelf, which is the Personal space now. Space reads go through the session-scoped Space
 * route with the qualified session id, so a remote session's file is read from its owning host.
 */
export function sessionFileUrl(sessionId: string, relativePath: string): string {
  const named = /^@?space:([a-z][a-z0-9-]{0,39})\/(.+)$/su.exec(relativePath);
  const shelf = /^@?artifact:host\/(.+)$/su.exec(relativePath)?.[1];
  if (named || shelf !== undefined) {
    const query = `space=${named?.[1] ?? 'personal'}&path=${encodeURIComponent(named?.[2] ?? shelf ?? '')}`;
    return `${hostApiPath()}/plugins/space/sessions/${encodeURIComponent(sessionId)}/content?${query}`;
  }
  const artifact = /^@?artifact:(.*)$/su.exec(relativePath)?.[1];
  const route = artifact === undefined ? 'file' : 'plugins/artifacts/content';
  return `${sessionApiPath(sessionId)}/${route}?path=${encodeURIComponent(artifact ?? relativePath)}`;
}

/** An uploaded composer attachment, read back from the session that stored it. */
export function sessionAttachmentUrl(sessionId: string, storedPath: string): string {
  return `${sessionApiPath(sessionId)}/attachments?path=${encodeURIComponent(storedPath)}`;
}

/**
 * Why a session asset could not be shown, decided by HTTP status only:
 * - `expired`: 404 from `/attachments` (attachments are kept for 7 days), no retry.
 * - `not-found`: 404 from any other file route, no retry.
 * - `no-access`: 401 or 403, no retry.
 * - `offline`: the request never reached a host (unbound or disconnected), retry.
 * - `failed`: any other status, retry.
 */
export type SessionAssetErrorKind = 'expired' | 'not-found' | 'no-access' | 'offline' | 'failed';

export function sessionAssetErrorKind(url: string, status: number | undefined): SessionAssetErrorKind {
  if (status === undefined) return 'offline';
  if (status === 404) return /\/attachments(?:\?|$)/u.test(url) ? 'expired' : 'not-found';
  if (status === 401 || status === 403) return 'no-access';
  return 'failed';
}
