import {
  type ApiMethod,
  type ApiRoutes,
  createApiClient,
  runBrowserCallback,
  sessionApiAddress,
} from '@agimon-ai/po-core/web';
import { browserTransport } from '@agimon-ai/po-web-security/browser';

import { api } from '../../../../../../generated/client';
import { AUTHOR_ARTIFACT_PREFIX, AUTHOR_SPACE_PREFIX } from '../../../../../constants/author';
import { SESSION_QUERY_PARAM } from '../../../../../types/authorApi';
import { authorKindForPath, structuredFormat } from '../../../../../types/authorKind';
import type { CsvDialect, DocumentFragment, DocumentOperation } from '../../../../../types/structuredDocuments';
import { isReadOnlyAuthorPath, saveAuthorFileBytes } from './authorFileSave';
import type { AuthorDocumentInput } from './authorViewportTypes';
import {
  authorDocument,
  authorDocumentAnnotations,
  putAuthorDocument,
  type AuthorWorkspaceDocument,
} from './authorWorkspaceStore';

export { authorKindForPath, isMermaidPath } from '../../../../../types/authorKind';

/** Package-owned source bytes, with artifact reads kept on po-artifact's guarded route. */
export function authorSessionFileUrl(sessionId: string, path: string): string {
  if (path.startsWith(AUTHOR_ARTIFACT_PREFIX)) {
    return artifactApi.session(sessionId).content.url({ query: { path: path.slice(AUTHOR_ARTIFACT_PREFIX.length) } });
  }
  return api.session(sessionId).file.url({ query: { path } });
}

/**
 * A Markdown image path read against the document's own folder, as GitHub reads
 * it, keeping the `artifact:` or `space:<id>/` scheme. Artifact and Space paths
 * are strictly contained within their root and never fall back to the workspace.
 */
export function authorMarkdownImagePath(documentPath: string, imagePath: string): string {
  if (documentPath.startsWith(AUTHOR_SPACE_PREFIX)) {
    const rest = documentPath.slice(AUTHOR_SPACE_PREFIX.length);
    const slash = rest.indexOf('/');
    if (slash <= 0) throw new Error('Invalid Space document path.');
    const spaceId = rest.slice(0, slash);
    const local = rest.slice(slash + 1);
    if (imagePath.startsWith('/')) throw new Error('Space images must use a relative path.');
    if (imagePath.includes('\\') || imagePath.includes('\0')) throw new Error('Invalid Space image path.');
    const segments = local.split('/').slice(0, -1);
    for (const segment of imagePath.split('/')) {
      if (segment === '' || segment === '.') continue;
      if (segment !== '..') segments.push(segment);
      else if (segments.length === 0 || segments.at(-1) === '') throw new Error('The image is outside this space.');
      else segments.pop();
    }
    if (segments.length === 0) throw new Error('The image is outside this space.');
    return `${AUTHOR_SPACE_PREFIX}${spaceId}/${segments.join('/')}`;
  }
  const artifact = documentPath.startsWith(AUTHOR_ARTIFACT_PREFIX);
  const local = artifact ? documentPath.slice(AUTHOR_ARTIFACT_PREFIX.length) : documentPath;
  if (imagePath.startsWith('/')) {
    if (artifact) throw new Error('Artifact images must use a relative path.');
    return imagePath;
  }
  const segments = local.split('/').slice(0, -1);
  for (const segment of imagePath.split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment !== '..') segments.push(segment);
    else if (segments.length === 0 || segments.at(-1) === '') throw new Error('The image is outside this folder.');
    else segments.pop();
  }
  return `${artifact ? AUTHOR_ARTIFACT_PREFIX : ''}${segments.join('/')}`;
}
/** The file name a person sees: the last path segment, without the `artifact:` or `space:<id>/` scheme. */
export function authorFileName(path: string): string {
  let local = path;
  if (path.startsWith(AUTHOR_ARTIFACT_PREFIX)) {
    local = path.slice(AUTHOR_ARTIFACT_PREFIX.length);
  } else if (path.startsWith(AUTHOR_SPACE_PREFIX)) {
    const rest = path.slice(AUTHOR_SPACE_PREFIX.length);
    const slash = rest.indexOf('/');
    local = slash > 0 ? rest.slice(slash + 1) : rest;
  }
  return local.split('/').at(-1) ?? local;
}

/**
 * po-artifact's read route, which owns the session artifact folder's guards.
 * Browser code cannot import that package, so its one raw route is restated.
 */
const artifactApi = createApiClient(
  { content: { method: 'GET', path: '/content', query: ['path'], raw: true } } as const satisfies ApiRoutes,
  {
    scopes: ['session'] as const,
    basePath: 'artifacts',
    transport: (input, init) => browserTransport.fetch(input, init),
    sessionAddress: sessionApiAddress,
  },
);

/** One document route, with the refusal the reader is shown: the route's own words, or its status. */
async function documentRequest<T>(
  method: ApiMethod<T>,
  sessionId: string,
  body: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<T> {
  const result = await method({
    body,
    query: { [SESSION_QUERY_PARAM]: sessionId },
    ...(signal === undefined ? {} : { signal }),
  });
  if (!result.ok) throw new Error(result.error === '' ? `Author document API failed (${result.status})` : result.error);
  return result.data;
}

/** Opening a new canvas adds its guide, briefly pausing the session's package routes. Retry only that refusal. */
export async function fetchAuthorSource(
  url: string,
  init: Pick<RequestInit, 'signal' | 'cache' | 'headers'>,
): Promise<Response> {
  for (let attempt = 1; ; attempt++) {
    init.signal?.throwIfAborted();
    const response = await browserTransport.fetch(url, init);
    if (response.status !== 503 || attempt === 5) return response;
    const body = (await response
      .clone()
      .json()
      .catch(() => undefined)) as { error?: unknown } | undefined;
    if (
      body?.error !== 'Session selection is not ready.' &&
      body?.error !== 'Session selection changed before dispatch.'
    )
      return response;
    await runBrowserCallback<void>(({ resolve, reject }) => {
      const signal = init.signal;
      if (signal?.aborted) {
        reject(signal.reason);
        return;
      }
      const onAbort = () => reject(signal?.reason);
      const timer = setTimeout(resolve, 200);
      signal?.addEventListener('abort', onAbort, { once: true });
      return () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
      };
    });
  }
}

async function imageSourceSha256(response: Response, signal?: AbortSignal): Promise<string> {
  signal?.throwIfAborted();
  const data = await response.arrayBuffer();
  signal?.throwIfAborted();
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', data));
  signal?.throwIfAborted();
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export async function loadAuthorDocument(
  sessionId: string,
  path: string,
  signal?: AbortSignal,
): Promise<AuthorDocumentInput> {
  const kind = authorKindForPath(path);
  const url = authorSessionFileUrl(sessionId, path);
  let response = await fetchAuthorSource(url, { signal, cache: 'no-store' });
  if (response.status === 413 && kind === 'video') {
    response = await fetchAuthorSource(url, { signal, headers: { range: 'bytes=0-0' } });
  }
  if (!response.ok) throw new Error(`Author could not open ${path} (${response.status})`);
  const sourceSha256 =
    response.headers.get('X-File-SHA256') ??
    (kind === 'image' && path.startsWith(AUTHOR_ARTIFACT_PREFIX) && response.status === 200
      ? await imageSourceSha256(response, signal)
      : undefined);
  const format = structuredFormat(path);
  if (format !== undefined) {
    const parsed = await documentRequest(api.session(sessionId).documentsOpen, sessionId, { path, format }, signal);
    if (!('fragments' in parsed) || !Array.isArray(parsed.fragments))
      throw new Error('Author returned an invalid structured document.');
    const parsedDigest = parsed.manifest?.sourceDigest;
    if (sourceSha256 !== undefined && parsedDigest !== undefined && sourceSha256 !== parsedDigest) {
      throw new Error('Document source changed while opening. Reopen the document.');
    }
    const csvDialect = format === 'csv' ? csvDialectFromMetadata(parsed.manifest?.metadata) : undefined;
    return {
      path,
      kind,
      title: authorFileName(path),
      structuredFormat: format,
      fragments: parsed.fragments,
      ...(csvDialect === undefined ? {} : { csvDialect }),
      originalFragments: parsed.fragments.map((fragment) => ({ ...fragment })),
      ...(sourceSha256 === undefined ? {} : { sourceSha256 }),
    };
  }
  const mediaUrl = kind === 'image' || kind === 'video' || kind === 'pdf' || kind === 'opaque' ? url : undefined;
  const content =
    kind === 'text' || kind === 'markdown' || kind === 'story-preview' || kind === 'html'
      ? await response.text()
      : undefined;
  return {
    path,
    kind,
    title: authorFileName(path),
    ...(content === undefined ? {} : { content }),
    ...(mediaUrl === undefined ? {} : { mediaUrl }),
    ...(sourceSha256 === undefined ? {} : { sourceSha256 }),
  };
}

function operationsFor(document: AuthorDocumentInput): DocumentOperation[] {
  const originals = new Map((document.originalFragments ?? []).map((fragment) => [fragment.id, fragment.text]));
  return (document.fragments ?? [])
    .filter((fragment) => !fragment.readOnly && originals.get(fragment.id) !== fragment.text)
    .map((fragment) => ({ fragmentId: fragment.id, replacement: fragment.text }));
}

function decodeBase64(value: string): Uint8Array {
  if (!/^(?:[A-Za-z\d+/]{4})*(?:[A-Za-z\d+/]{2}==|[A-Za-z\d+/]{3}=)?$/.test(value))
    throw new Error('Invalid serialized document bytes.');
  const binary = atob(value);
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

function imageMimeType(path: string): 'image/png' | 'image/jpeg' | 'image/webp' | undefined {
  const extension = path.split('.').at(-1)?.toLowerCase();
  if (extension === 'png') return 'image/png';
  if (extension === 'jpg' || extension === 'jpeg') return 'image/jpeg';
  if (extension === 'webp') return 'image/webp';
  return undefined;
}

async function croppedImageBytes(documentInput: AuthorDocumentInput, signal?: AbortSignal): Promise<Blob> {
  const { crop, mediaUrl } = documentInput;
  if (crop === undefined || mediaUrl === undefined) throw new Error('This Author image has no crop source.');
  const mimeType = imageMimeType(documentInput.path);
  if (mimeType === undefined) throw new Error('This image format cannot preserve its encoding after crop.');
  const response = await browserTransport.fetch(mediaUrl, { signal, cache: 'no-store' });
  if (!response.ok) throw new Error(`Author could not read the image before saving (${response.status})`);
  const bitmap = await createImageBitmap(await response.blob());
  try {
    const sourceX = Math.round(crop.x * bitmap.width);
    const sourceY = Math.round(crop.y * bitmap.height);
    const sourceWidth = Math.max(1, Math.round(crop.width * bitmap.width));
    const sourceHeight = Math.max(1, Math.round(crop.height * bitmap.height));
    const canvas = window.document.createElement('canvas');
    canvas.width = sourceWidth;
    canvas.height = sourceHeight;
    const context = canvas.getContext('2d');
    if (context === null) throw new Error('Canvas is unavailable for image crop.');
    context.drawImage(bitmap, sourceX, sourceY, sourceWidth, sourceHeight, 0, 0, sourceWidth, sourceHeight);
    const blob = await runBrowserCallback<Blob | null>(({ resolve }) => canvas.toBlob(resolve, mimeType));
    if (blob === null || blob.type !== mimeType)
      throw new Error('The browser cannot encode this cropped image format.');
    return blob;
  } finally {
    bitmap.close();
  }
}

async function bytesToSave(sessionId: string, document: AuthorDocumentInput, signal?: AbortSignal): Promise<BodyInit> {
  if (
    document.kind === 'text' ||
    document.kind === 'markdown' ||
    document.kind === 'story-preview' ||
    document.kind === 'html'
  )
    return document.content ?? '';
  if (document.kind === 'image' && document.crop !== undefined) return await croppedImageBytes(document, signal);
  if (document.structuredFormat === undefined) throw new Error('This Author view cannot be saved.');
  const operations = operationsFor(document);
  const request = {
    path: document.path,
    format: document.structuredFormat,
    operations,
    ...(document.csvDialect === undefined ? {} : { csvDialect: document.csvDialect }),
  };
  const preflight = await documentRequest(api.session(sessionId).documentsPreflight, sessionId, request, signal);
  if (preflight.sourceDigest !== undefined && preflight.sourceDigest !== document.sourceSha256) {
    throw new Error('Document source changed before saving. Reopen the document.');
  }
  if (!preflight.accepted)
    throw new Error(preflight.issues.map((issue) => issue.message).join('\n') || 'Author preflight rejected the edit.');
  const serialized = await documentRequest(
    api.session(sessionId).documentsSerialize,
    sessionId,
    { ...request, preflightDigest: preflight.digest },
    signal,
  );
  if (serialized.encoding !== 'base64') throw new Error('Author serialize returned an unsupported encoding.');
  const bytes = decodeBase64(serialized.bytes);
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

export async function saveAuthorDocument(
  sessionId: string,
  document: AuthorDocumentInput,
  signal?: AbortSignal,
): Promise<string> {
  if (isReadOnlyAuthorPath(document.path)) throw new Error('Artifacts are read-only.');
  if (document.sourceSha256 === undefined) throw new Error('This Author view has no source digest.');
  return await saveAuthorFileBytes(
    (input, init) => browserTransport.fetch(input, init),
    api.session(sessionId).fileWrite.url({ query: { path: document.path } }),
    document.path,
    await bytesToSave(sessionId, document, signal),
    document.sourceSha256,
    signal,
  );
}

function csvDialectFromMetadata(
  metadata: Record<string, string | number | boolean> | undefined,
): CsvDialect | undefined {
  if (metadata === undefined) return undefined;
  const { delimiter, quote, recordDelimiter } = metadata;
  if (
    (delimiter !== ',' && delimiter !== ';' && delimiter !== '\t' && delimiter !== '|') ||
    (quote !== '"' && quote !== "'") ||
    (recordDelimiter !== '\n' && recordDelimiter !== '\r\n')
  ) {
    throw new Error('Author document API returned an invalid CSV dialect.');
  }
  return { delimiter, quote, recordDelimiter };
}

export function editableStructuredFragments(document: AuthorDocumentInput): readonly DocumentFragment[] {
  return document.fragments ?? [];
}

/** Reloading from disk replaces local edits, so it asks first while any edit or unsent note would be affected. */
export function authorReloadNeedsConfirm(sessionId: string, path: string): boolean {
  const document = authorDocument(sessionId, path);
  if (document === undefined) return false;
  const collection = authorDocumentAnnotations(sessionId, path);
  return document.revisions.length > 0 || collection.annotations.length > 0 || collection.candidate !== undefined;
}

/** Reads the file again and replaces the loaded view; text notes follow their passage into the new source. */
export async function reloadAuthorDocument(
  sessionId: string,
  path: string,
  signal?: AbortSignal,
): Promise<AuthorWorkspaceDocument> {
  return putAuthorDocument(sessionId, await loadAuthorDocument(sessionId, path, signal), { discardEdits: true });
}

/**
 * Follows a change made elsewhere without asking, but only while nothing local would be replaced.
 * Checked again after the read, so a note made while the file loads is never discarded.
 * Returns false when the person must decide.
 */
export async function followAuthorDocument(sessionId: string, path: string, signal?: AbortSignal): Promise<boolean> {
  const before = authorDocument(sessionId, path);
  const loaded = await loadAuthorDocument(sessionId, path, signal);
  signal?.throwIfAborted();
  const current = authorDocument(sessionId, path);
  if (loaded.sourceSha256 !== undefined && current?.sourceSha256 === loaded.sourceSha256) return true;
  if (authorReloadNeedsConfirm(sessionId, path)) return false;
  if (current !== before) return true;
  putAuthorDocument(sessionId, loaded, { discardEdits: true });
  return true;
}
