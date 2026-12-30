import {
  type ApiRoutes,
  apiResponse,
  createApiClient,
  decodeBase64,
  encodeBase64,
  nativeApiTransport,
  sessionApiAddress,
} from '@agimon-ai/po-core/native';

import { AUTHOR_ARTIFACT_PREFIX, AUTHOR_SPACE_PREFIX } from '../../../../../constants/author';
import type { AuthorOpenFileResult } from '../../../../../types/author';
import type {
  CsvDialect,
  DocumentFragment,
  DocumentOperation,
  DocumentPreflightReport,
  ParsedStructuredDocument,
} from '../../../../../types/structuredDocuments';
import { saveAuthorFileBytes } from './authorFileSave';

// The native shell installs this UTF-8 decoder before loading compositions; RN's types omit it.
declare const TextDecoder: new () => { decode(bytes: Uint8Array): string };
export type AuthorNativeStructuredFormat = 'csv' | 'xlsx' | 'pptx';

export interface AuthorNativeStructuredFile {
  kind: 'structured';
  format: AuthorNativeStructuredFormat;
  fragments: DocumentFragment[];
  originalFragments: readonly DocumentFragment[];
  sourceSha256: string;
  csvDialect?: CsvDialect;
}

export type AuthorNativeFile =
  | { kind: 'image'; data: string; mimeType: string; sourceSha256?: string }
  | { kind: 'pdf'; bytes: Uint8Array; mimeType: string; sourceSha256?: string }
  | { kind: 'video'; bytes: Uint8Array; mimeType: string; sourceSha256?: string }
  | { kind: 'text'; text: string; sourceSha256?: string }
  | AuthorNativeStructuredFile;

const MAX_FILE_BYTES = 5 * 1024 * 1024;
// RN Image draws these on both platforms. SVG opens as text: RN Image cannot draw it.
const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/bmp']);
const TEXT_EXTENSIONS = new Set([
  'md',
  'mmd',
  'mermaid',
  'txt',
  'json',
  'yaml',
  'yml',
  'xml',
  'svg',
  'css',
  'html',
  'htm',
  'js',
  'jsx',
  'ts',
  'tsx',
]);
function structuredFormat(path: string): AuthorNativeStructuredFormat | undefined {
  const extension = extensionOf(path);
  return extension === 'csv' || extension === 'xlsx' || extension === 'pptx' ? extension : undefined;
}

const IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp']);
const VIDEO_MIMES: Readonly<Record<string, string>> = {
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  mov: 'video/quicktime',
  webm: 'video/webm',
};
const IMAGE_SAVE_MAX_BYTES = 32 * 1024 * 1024;
const PDF_MAX_BYTES = 32 * 1024 * 1024;
const VIDEO_MAX_BYTES = 128 * 1024 * 1024;
const READ_CHUNK_BYTES = 1024 * 1024;
const extensionOf = (path: string) => path.toLowerCase().split('/').at(-1)?.split('.').slice(1).at(-1) ?? '';

/** Resolve Markdown relative image paths strictly within a Space or Artifact root on Native. */
export function authorNativeMarkdownImagePath(documentPath: string, imagePath: string): string {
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

/** Reuse the native decoder's supported image paths for canvas-specific host layout. */
export function authorNativeIsImage(path: string): boolean {
  return IMAGE_EXTENSIONS.has(extensionOf(path));
}

/** Whether the phone's canvas can mark this path up; anything else stays with its own viewer. */
export function authorNativeCanOpen(path: string): boolean {
  const extension = extensionOf(path);
  return (
    extension === 'pdf' ||
    VIDEO_MIMES[extension] !== undefined ||
    structuredFormat(path) !== undefined ||
    authorNativeIsImage(path) ||
    TEXT_EXTENSIONS.has(extension)
  );
}
/**
 * The raw reads Author's canvas already uses, restated for the native transport:
 * po-artifact's guarded artifact read and Author's session file API, plus the
 * document routes from apiRoutes.ts, whose definer the phone does not load.
 */
const artifactFiles = createApiClient(
  { content: { method: 'GET', path: '/content', query: ['path'], raw: true } } as const satisfies ApiRoutes,
  {
    scopes: ['session'] as const,
    basePath: 'artifacts',
    transport: nativeApiTransport,
    sessionAddress: sessionApiAddress,
  },
);
const sessionFiles = createApiClient(
  {
    file: { method: 'GET', path: '/file', query: ['path'], raw: true },
    fileWrite: { method: 'PUT', path: '/file', query: ['path'], raw: true },
    documentsOpen: {
      method: 'POST',
      path: '/documents/open',
      query: ['session'],
      response: apiResponse<AuthorOpenFileResult | ParsedStructuredDocument>(),
    },
    documentsPreflight: {
      method: 'POST',
      path: '/documents/preflight',
      query: ['session'],
      response: apiResponse<DocumentPreflightReport>(),
    },
    documentsSerialize: {
      method: 'POST',
      path: '/documents/serialize',
      query: ['session'],
      response: apiResponse<{ bytes: string; encoding: string }>(),
    },
  } as const satisfies ApiRoutes,
  {
    scopes: ['session'] as const,
    basePath: 'author',
    transport: nativeApiTransport,
    sessionAddress: sessionApiAddress,
  },
);

/** Opens the agent's canvas and returns the digest read for this open, not a document revision. */
export async function openAuthorNativeCanvas(
  sessionId: string,
  path: string,
  signal: AbortSignal,
): Promise<{ alias: string; path: string; sourceSha256: string }> {
  const result = await sessionFiles
    .session(sessionId)
    .documentsOpen({ body: { path }, query: { session: sessionId }, signal });
  if (!result.ok) throw new Error(result.error || `Author canvas could not open (${String(result.status)})`);
  if (
    !('alias' in result.data) ||
    typeof result.data.alias !== 'string' ||
    !/^[a-z][a-z0-9_-]{0,63}$/.test(result.data.alias) ||
    result.data.alias.trim() !== result.data.alias
  )
    throw new Error('The Author canvas did not return a valid alias.');
  if (typeof result.data.path !== 'string' || result.data.path.length < 1 || result.data.path.length > 4096)
    throw new Error('The Author canvas did not return a valid path.');
  if (!validDigest(result.data.sourceSha256))
    throw new Error('The Author canvas did not return a valid source digest.');
  return { alias: result.data.alias, path: result.data.path, sourceSha256: result.data.sourceSha256 };
}

/** Writes only against the digest we read. A stale document is refused, never silently overwritten. */
export async function saveAuthorNativeText(
  sessionId: string,
  path: string,
  text: string,
  sourceSha256: string,
  signal: AbortSignal,
): Promise<string> {
  if (path.startsWith(AUTHOR_ARTIFACT_PREFIX)) throw new Error('Artifacts are read-only.');
  if (!/^[a-f0-9]{64}$/.test(sourceSha256)) throw new Error('This Author view has no valid source digest.');
  if (new Blob([text]).size > MAX_FILE_BYTES) throw new Error('This file is too large to save here.');
  return await saveAuthorNativeBytes(sessionId, path, text, sourceSha256, signal);
}

/** Saves a crop without changing the original file's image encoding. */
export async function saveAuthorNativeImage(
  sessionId: string,
  path: string,
  image: { bytes: Uint8Array; mimeType: 'image/png' | 'image/jpeg' },
  sourceSha256: string,
  signal: AbortSignal,
): Promise<string> {
  if (path.startsWith(AUTHOR_ARTIFACT_PREFIX)) throw new Error('Artifacts are read-only.');
  if (!validDigest(sourceSha256)) throw new Error('This Author view has no valid source digest.');
  const extension = extensionOf(path);
  const mimeType =
    extension === 'png' ? 'image/png' : extension === 'jpg' || extension === 'jpeg' ? 'image/jpeg' : undefined;
  if (mimeType === undefined || image.mimeType !== mimeType)
    throw new Error('The cropped image encoding does not match its path.');
  const bytes = image.bytes;
  if (bytes.byteLength === 0 || bytes.byteLength > IMAGE_SAVE_MAX_BYTES)
    throw new Error('This image is empty or too large to save here.');
  const signature = mimeType === 'image/png' ? [137, 80, 78, 71, 13, 10, 26, 10] : [255, 216, 255];
  if (!signature.every((byte, index) => bytes[index] === byte))
    throw new Error('The cropped image bytes do not match their encoding.');
  const digest = await saveAuthorNativeBytes(
    sessionId,
    path,
    bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer,
    sourceSha256,
    signal,
  );
  if (digest === sourceSha256) throw new Error('Author save returned a stale digest.');
  return digest;
}

async function saveAuthorNativeBytes(
  sessionId: string,
  path: string,
  body: string | ArrayBuffer,
  sourceSha256: string,
  signal: AbortSignal,
): Promise<string> {
  return await saveAuthorFileBytes(
    nativeApiTransport,
    sessionFiles.session(sessionId).fileWrite.url({ query: { path } }),
    path,
    body,
    sourceSha256,
    signal,
  );
}

/** Reads one document for marking up on the phone: an image as base64, anything textual as a string. */
export async function loadAuthorFile(sessionId: string, path: string, signal: AbortSignal): Promise<AuthorNativeFile> {
  const format = structuredFormat(path);
  if (format !== undefined) return await loadStructuredFile(sessionId, path, format, signal);
  const artifact = path.startsWith(AUTHOR_ARTIFACT_PREFIX);
  const query = { path: artifact ? path.slice(AUTHOR_ARTIFACT_PREFIX.length) : path };
  const load = async (headers: Record<string, string>): Promise<Response> => {
    if (signal.aborted) throw new Error('Opening was cancelled.');
    const result = artifact
      ? await artifactFiles.session(sessionId).content({ query, headers, signal })
      : await sessionFiles.session(sessionId).file({ query, headers, signal });
    const response = result.response;
    if (result.status === 412) throw new Error('This file changed. Reopen it.');
    const empty = result.status === 416 && response?.headers.get('content-range') === 'bytes */0';
    if (!result.ok && !empty) throw new Error(result.error || 'This file could not be read.');
    if (!response) throw new Error('This file could not be read.');
    return response;
  };
  const response = await load({ Range: `bytes=0-${READ_CHUNK_BYTES - 1}` });
  const extension = extensionOf(query.path);
  const mediaMime = extension === 'pdf' ? 'application/pdf' : VIDEO_MIMES[extension];
  const limit = extension === 'pdf' ? PDF_MAX_BYTES : mediaMime ? VIDEO_MAX_BYTES : MAX_FILE_BYTES;
  if (Number(response.headers.get('content-length') ?? 0) > limit)
    throw new Error('This file is too large to open here.');
  const mimeType = (response.headers.get('content-type')?.split(';')[0]?.trim() ?? '').toLowerCase();
  const sourceSha256 = response.headers.get('X-File-SHA256') ?? undefined;
  let bytes: Uint8Array;
  if (response.status === 206) {
    const range = /^bytes 0-(\d+)\/(\d+)$/.exec(response.headers.get('content-range') ?? '');
    const size = range ? Number(range[2]) : NaN;
    const version = response.headers.get('etag');
    if (!Number.isSafeInteger(size) || size < 1 || !version || version.startsWith('W/'))
      throw new Error('This file returned an invalid range or version.');
    if (size > limit) throw new Error('This file is too large to open here.');
    if (Number(range![1]) !== Math.min(READ_CHUNK_BYTES, size) - 1)
      throw new Error('This file returned an invalid range.');
    // ponytail: assemble at most 128 MiB. Stream to native storage if larger videos matter.
    bytes = new Uint8Array(size);
    let part = response;
    for (let offset = 0; offset < size; offset += READ_CHUNK_BYTES) {
      const end = Math.min(offset + READ_CHUNK_BYTES, size) - 1;
      if (offset > 0) part = await load({ Range: `bytes=${offset}-${end}`, 'If-Match': version });
      if (
        part.status !== 206 ||
        part.headers.get('etag') !== version ||
        part.headers.get('content-range') !== `bytes ${offset}-${end}/${size}`
      )
        throw new Error('This file changed or returned an invalid range.');
      const chunk = new Uint8Array(await part.arrayBuffer());
      if (signal.aborted) throw new Error('Opening was cancelled.');
      if (chunk.byteLength !== end - offset + 1) throw new Error('This file response is incomplete.');
      bytes.set(chunk, offset);
    }
  } else {
    bytes = new Uint8Array(await response.arrayBuffer());
    if (signal.aborted) throw new Error('Opening was cancelled.');
    if (response.status === 416 && bytes.byteLength !== 0) throw new Error('This file response is incomplete.');
    if (bytes.byteLength > limit) throw new Error('This file is too large to open here.');
  }
  if (mediaMime !== undefined) {
    return {
      kind: extension === 'pdf' ? 'pdf' : 'video',
      bytes,
      mimeType: mediaMime,
      ...(sourceSha256 === undefined ? {} : { sourceSha256 }),
    };
  }
  if (IMAGE_TYPES.has(mimeType)) {
    return {
      kind: 'image',
      data: encodeBase64(bytes),
      mimeType,
      ...(sourceSha256 === undefined ? {} : { sourceSha256 }),
    };
  }
  if (mimeType.startsWith('text/') || mimeType === 'application/json' || TEXT_EXTENSIONS.has(extension)) {
    const text = new TextDecoder().decode(bytes);
    if (new Blob([text]).size > MAX_FILE_BYTES) throw new Error('This file is too large to open here.');
    return { kind: 'text', text, ...(sourceSha256 === undefined ? {} : { sourceSha256 }) };
  }
  throw new Error('This kind of file cannot be marked up on this device yet.');
}

/** Resolves a relative Markdown image path against an Author document, preserving the `artifact:` root. */
function resolveAuthorMarkdownImagePath(documentPath: string, imagePath: string): string {
  if (imagePath.includes('\\') || imagePath.includes('\0')) throw new Error('Invalid Markdown image path.');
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
  if (segments.length === 0) throw new Error('The image is outside this folder.');
  return `${artifact ? AUTHOR_ARTIFACT_PREFIX : ''}${segments.join('/')}`;
}

/** Loads a relative Markdown image on native, keeping `artifact:` reads on po-artifact's guarded route. */
export async function loadAuthorMarkdownImage(
  sessionId: string,
  documentPath: string,
  imagePath: string,
): Promise<{ url: string; dispose(): void }> {
  const target = resolveAuthorMarkdownImagePath(documentPath, imagePath);
  const controller = new AbortController();
  const file = await loadAuthorFile(sessionId, target, controller.signal);
  if (file.kind !== 'image') throw new Error('This Markdown asset is not an image.');
  return {
    url: `data:${file.mimeType};base64,${file.data}`,
    dispose: () => controller.abort(),
  };
}

const validDigest = (value: unknown): value is string =>
  typeof value === 'string' && value.length === 64 && /^[a-f0-9]{64}$/.test(value);

async function loadStructuredFile(
  sessionId: string,
  path: string,
  format: AuthorNativeStructuredFormat,
  signal: AbortSignal,
): Promise<AuthorNativeStructuredFile> {
  const result = await sessionFiles.session(sessionId).documentsOpen({
    body: { path, format },
    query: { session: sessionId },
    signal,
  });
  if (!result.ok) throw new Error(result.error || 'This document could not be parsed.');
  const parsed = result.data;
  if (
    !('fragments' in parsed) ||
    !Array.isArray(parsed.fragments) ||
    parsed.manifest?.format !== format ||
    !validDigest(parsed.manifest.sourceDigest)
  )
    throw new Error('Author returned an invalid structured document or source digest.');
  if (
    !Number.isSafeInteger(parsed.manifest.byteLength) ||
    parsed.manifest.byteLength < 0 ||
    parsed.manifest.byteLength > MAX_FILE_BYTES ||
    new Blob([JSON.stringify(parsed.fragments)]).size > MAX_FILE_BYTES
  )
    throw new Error('This file is too large to open here.');
  const ids = new Set<string>();
  for (const fragment of parsed.fragments) {
    if (typeof fragment.id !== 'string' || typeof fragment.text !== 'string' || ids.has(fragment.id))
      throw new Error('Author returned invalid structured fragments.');
    ids.add(fragment.id);
  }
  let csvDialect: CsvDialect | undefined;
  if (format === 'csv') {
    const { delimiter, quote, recordDelimiter } = parsed.manifest.metadata ?? {};
    if (
      (delimiter !== ',' && delimiter !== ';' && delimiter !== '\t' && delimiter !== '|') ||
      (quote !== '"' && quote !== "'") ||
      (recordDelimiter !== '\n' && recordDelimiter !== '\r\n')
    )
      throw new Error('Author returned an invalid CSV dialect.');
    csvDialect = { delimiter, quote, recordDelimiter };
  }
  if (signal.aborted) throw new Error('Opening was cancelled.');
  return {
    kind: 'structured',
    format,
    fragments: parsed.fragments,
    originalFragments: parsed.fragments.map((fragment) => ({ ...fragment })),
    sourceSha256: parsed.manifest.sourceDigest,
    ...(csvDialect === undefined ? {} : { csvDialect }),
  };
}

/** The server owns parsing and preservation. Native sends only replacements of known editable fragments. */
export async function saveAuthorNativeStructured(
  sessionId: string,
  path: string,
  file: AuthorNativeStructuredFile,
  signal: AbortSignal,
): Promise<string> {
  if (path.startsWith(AUTHOR_ARTIFACT_PREFIX)) throw new Error('Artifacts are read-only.');
  if (!validDigest(file.sourceSha256)) throw new Error('This Author view has no valid source digest.');
  if (structuredFormat(path) !== file.format)
    throw new Error('The structured document format does not match its path.');
  const originals = new Map(file.originalFragments.map((fragment) => [fragment.id, fragment]));
  const seen = new Set<string>();
  const operations: DocumentOperation[] = [];
  for (const fragment of file.fragments) {
    const original = originals.get(fragment.id);
    if (original === undefined || seen.has(fragment.id)) throw new Error('Unknown or duplicate structured fragment.');
    seen.add(fragment.id);
    if (original.text === fragment.text) continue;
    if (original.readOnly || fragment.readOnly) throw new Error('This structured fragment is read-only.');
    operations.push({ fragmentId: fragment.id, replacement: fragment.text });
  }
  if (seen.size !== originals.size) throw new Error('Structured fragments cannot be removed.');
  if (operations.length > 100_000 || new Blob([JSON.stringify(operations)]).size > MAX_FILE_BYTES)
    throw new Error('This file is too large to save here.');
  const body = {
    path,
    format: file.format,
    operations,
    ...(file.csvDialect === undefined ? {} : { csvDialect: file.csvDialect }),
  };
  const client = sessionFiles.session(sessionId);
  const preflight = await client.documentsPreflight({ body, query: { session: sessionId }, signal });
  if (!preflight.ok) throw new Error(preflight.error || 'Author preflight failed.');
  if (!validDigest(preflight.data.sourceDigest) || preflight.data.sourceDigest !== file.sourceSha256)
    throw new Error('Document source changed before saving. Reopen the document.');
  if (!preflight.data.accepted)
    throw new Error(
      preflight.data.issues.map((issue) => issue.message).join('\n') || 'Author preflight rejected the edit.',
    );
  if (!validDigest(preflight.data.digest)) throw new Error('Author preflight returned an invalid digest.');
  const serialized = await client.documentsSerialize({
    body: { ...body, preflightDigest: preflight.data.digest },
    query: { session: sessionId },
    signal,
  });
  if (!serialized.ok) throw new Error(serialized.error || 'Author serialization failed.');
  if (serialized.data.encoding !== 'base64' || typeof serialized.data.bytes !== 'string')
    throw new Error('Author serialize returned an unsupported encoding.');
  if (serialized.data.bytes.length > Math.ceil(MAX_FILE_BYTES / 3) * 4)
    throw new Error('This file is too large to save here.');
  const bytes = decodeBase64(serialized.data.bytes);
  if (bytes.byteLength > MAX_FILE_BYTES) throw new Error('This file is too large to save here.');
  return await saveAuthorNativeBytes(
    sessionId,
    path,
    bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer,
    file.sourceSha256,
    signal,
  );
}
