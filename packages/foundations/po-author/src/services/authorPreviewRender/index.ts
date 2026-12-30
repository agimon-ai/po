import {
  ArtifactAccessError,
  openArtifact,
  readArtifactBytes,
  validateArtifactRead,
} from '@agimon-ai/po-artifact/artifactFiles';
import { PO_SESSION_TEMP_DIR } from '@agimon-ai/po-core/platform';
import { parse } from 'csv-parse/browser/esm/sync';

import { AUTHOR_TEMPORARY_PREFIX } from '../../constants/author';
import { authorKindForPath, isMermaidPath } from '../../types/authorKind';
import type {
  AuthorPreviewProvider,
  AuthorPreviewRequest,
  AuthorRenderedPreview,
} from '../../types/authorPreviewRender';
import { parseMarkdownSlides, parseXlsx, readOoxmlArchive } from '../structuredDocuments';
import { detectDialect } from '../structuredDocuments/csv';
import {
  AUTHOR_DOCUMENT_MAX_BYTES,
  readSource,
  resolveDocument,
  type AuthorDocumentSource,
} from '../structuredDocuments/document';
import { decodeXmlText } from '../structuredDocuments/xmlText';
import type { AuthorPreviewDocumentAccess, AuthorPreviewRenderer, AuthorPreviewRendererOptions } from './type';

export type { AuthorPreviewDocumentAccess, AuthorPreviewRenderer, AuthorPreviewRendererOptions } from './type';

const ID_PATTERN = /^[a-z][a-z0-9-]{0,31}$/u;

export const AUTHOR_PREVIEW_TEXT_MAX_BYTES = 4 * 1024;
export const AUTHOR_PREVIEW_HTML_MAX_BYTES = 64 * 1024;
export const AUTHOR_PREVIEW_TABLE_MAX_ROWS = 20;
export const AUTHOR_PREVIEW_TABLE_MAX_COLUMNS = 10;
export const AUTHOR_PREVIEW_SLIDES_MAX_TITLES = 12;

/** The media types for every extension `authorKindForPath` reads as image, video, or PDF. */
const MEDIA_TYPES: Readonly<Record<string, string>> = {
  avif: 'image/avif',
  bmp: 'image/bmp',
  gif: 'image/gif',
  jpeg: 'image/jpeg',
  jpg: 'image/jpeg',
  png: 'image/png',
  svg: 'image/svg+xml',
  webp: 'image/webp',
  m4v: 'video/mp4',
  mov: 'video/quicktime',
  mp4: 'video/mp4',
  webm: 'video/webm',
  pdf: 'application/pdf',
};

const unavailable = (reason: string): AuthorRenderedPreview => ({ kind: 'unavailable', reason });

/** Cuts at most `limit` bytes without splitting a UTF-8 sequence. */
function excerpt(bytes: Uint8Array, limit: number): { text: string; truncated: boolean } {
  if (bytes.byteLength <= limit) return { text: new TextDecoder().decode(bytes), truncated: false };
  let end = limit;
  while (end > 0 && ((bytes[end] ?? 0) & 0xc0) === 0x80) end -= 1;
  return { text: new TextDecoder().decode(bytes.subarray(0, end)), truncated: true };
}

const capOf = (request: AuthorPreviewRequest, cap: number): number =>
  request.maxBytes === undefined ? cap : Math.min(request.maxBytes, cap);

function languageOf(path: string, kind: 'text' | 'markdown'): string | undefined {
  if (isMermaidPath(path)) return 'mermaid';
  if (kind === 'markdown') return 'markdown';
  return path.toLowerCase().split('.').at(-1);
}

function csvTable(bytes: Uint8Array): AuthorRenderedPreview {
  const text = new TextDecoder().decode(bytes);
  const dialect = detectDialect(text);
  // A preview reads values only, so formula-looking cells and ragged rows are shown as text rather than refused.
  const records = parse(text, {
    bom: true,
    delimiter: dialect.delimiter,
    quote: dialect.quote,
    record_delimiter: [dialect.recordDelimiter],
    relax_column_count: true,
    relax_quotes: true,
    skip_empty_lines: false,
    // One record past the cap is enough to know the table is truncated.
    to: AUTHOR_PREVIEW_TABLE_MAX_ROWS + 1,
  }) as string[][];
  const rows = records.slice(0, AUTHOR_PREVIEW_TABLE_MAX_ROWS);
  return {
    kind: 'table',
    rows: rows.map((row) => row.slice(0, AUTHOR_PREVIEW_TABLE_MAX_COLUMNS)),
    truncated:
      records.length > AUTHOR_PREVIEW_TABLE_MAX_ROWS ||
      rows.some((row) => row.length > AUTHOR_PREVIEW_TABLE_MAX_COLUMNS),
  };
}

function cellPosition(reference: string): { row: number; column: number } | undefined {
  const match = /^([A-Z]+)(\d+)$/u.exec(reference);
  if (!match) return undefined;
  const column = (match[1] ?? '').split('').reduce((total, letter) => total * 26 + letter.charCodeAt(0) - 64, 0);
  return { row: Number(match[2]), column };
}

async function xlsxTable(bytes: Uint8Array): Promise<AuthorRenderedPreview> {
  const document = await parseXlsx(bytes);
  const sheets = new Map<string, { row: number; column: number; text: string }[]>();
  for (const fragment of document.fragments) {
    const separator = fragment.location.lastIndexOf('!');
    const position = cellPosition(fragment.location.slice(separator + 1));
    if (separator === -1 || position === undefined) continue;
    const entry = fragment.location.slice(0, separator);
    sheets.set(entry, [...(sheets.get(entry) ?? []), { ...position, text: fragment.text }]);
  }
  const first = [...sheets.keys()].sort((left, right) => left.localeCompare(right, undefined, { numeric: true }))[0];
  if (first === undefined) return { kind: 'table', rows: [], truncated: false };
  const cells = sheets.get(first) ?? [];
  const height = Math.max(0, ...cells.map((cell) => cell.row));
  const width = Math.max(0, ...cells.map((cell) => cell.column));
  const rows = Array.from({ length: Math.min(height, AUTHOR_PREVIEW_TABLE_MAX_ROWS) }, () =>
    Array.from({ length: Math.min(width, AUTHOR_PREVIEW_TABLE_MAX_COLUMNS) }, () => ''),
  );
  for (const cell of cells) {
    const row = rows[cell.row - 1];
    if (row !== undefined && cell.column <= row.length) row[cell.column - 1] = cell.text;
  }
  return {
    kind: 'table',
    sheet: first
      .split('/')
      .at(-1)
      ?.replace(/\.xml$/iu, ''),
    rows,
    truncated: height > AUTHOR_PREVIEW_TABLE_MAX_ROWS || width > AUTHOR_PREVIEW_TABLE_MAX_COLUMNS,
  };
}

/** Each slide's first text paragraph, read from the archive so styled runs never refuse the preview. */
async function pptxTitles(bytes: Uint8Array): Promise<AuthorRenderedPreview> {
  const archive = await readOoxmlArchive(bytes);
  const slides = archive.entries
    .filter((entry) => /^ppt\/slides\/slide\d+\.xml$/iu.test(entry.name))
    .sort((left, right) => left.name.localeCompare(right.name, undefined, { numeric: true }));
  const titles = slides.slice(0, AUTHOR_PREVIEW_SLIDES_MAX_TITLES).map((entry) => {
    const xml = new TextDecoder().decode(entry.data);
    for (const paragraph of xml.matchAll(/<a:p(?:\s[^>]*)?>([\s\S]*?)<\/a:p>/gu)) {
      const text = [...(paragraph[1] ?? '').matchAll(/<a:t(?:\s[^>]*)?>([\s\S]*?)<\/a:t>/gu)]
        .map((run) => decodeXmlText(run[1] ?? ''))
        .join('')
        .trim();
      if (text) return text;
    }
    return '';
  });
  return { kind: 'slides', titles, truncated: slides.length > AUTHOR_PREVIEW_SLIDES_MAX_TITLES };
}

function markdownTitles(bytes: Uint8Array): AuthorRenderedPreview {
  const slides = parseMarkdownSlides(bytes).fragments;
  const titles = slides.slice(0, AUTHOR_PREVIEW_SLIDES_MAX_TITLES).map((slide) => {
    const lines = slide.text.split(/\r?\n/u).map((line) => line.trim());
    const heading = lines.find((line) => /^#{1,6}\s/u.test(line));
    return (heading ?? lines.find((line) => line !== '') ?? '').replace(/^#{1,6}\s+/u, '');
  });
  return { kind: 'slides', titles, truncated: slides.length > AUTHOR_PREVIEW_SLIDES_MAX_TITLES };
}

function mediaPreview(
  kind: 'image' | 'video' | 'pdf',
  source: AuthorDocumentSource,
  access: AuthorPreviewDocumentAccess,
  request: AuthorPreviewRequest,
): AuthorRenderedPreview {
  // Media bytes stay on disk: admit the reference as the read routes would, and let the client load it.
  if (source.kind === 'artifact') validateArtifactRead(source.relative, access.workflowVisible);
  const relative = source.kind === 'artifact' ? source.relative : source.path;
  return {
    kind,
    src: { scope: source.kind === 'artifact' ? 'artifacts' : 'workspace', path: relative },
    mimeType: MEDIA_TYPES[relative.toLowerCase().split('.').at(-1) ?? ''] ?? 'application/octet-stream',
    ...(kind === 'video' && request.timeSeconds !== undefined ? { timeSeconds: request.timeSeconds } : {}),
  };
}

function renderTemporaryError(error: unknown): AuthorRenderedPreview {
  if (error instanceof ArtifactAccessError) {
    if (error.status === 503 || error.message === 'Artifacts are unavailable on this host.')
      return unavailable('Temporary files are not available on this host.');
    if (error.status === 404) return unavailable('Temporary file is no longer available.');
    if (error.status === 403) return unavailable('Temporary file cannot be read.');
    return unavailable(error.message);
  }
  return unavailable(error instanceof Error ? error.message : String(error));
}

function validTemporaryRelative(relative: string): boolean {
  if (relative.length === 0 || relative.startsWith('/') || relative.includes('\\') || relative.includes('\0'))
    return false;
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/u.test(relative)) return false;
  return relative.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..');
}

async function renderTemporaryPreview(
  relative: string,
  kind: Exclude<ReturnType<typeof authorKindForPath>, 'story-preview' | 'opaque'>,
  access: AuthorPreviewDocumentAccess,
  request: AuthorPreviewRequest,
  signal: AbortSignal,
): Promise<AuthorRenderedPreview> {
  if (!validTemporaryRelative(relative)) return unavailable('Invalid temporary file path.');
  const tempRoot = access.environment?.[PO_SESSION_TEMP_DIR];
  if (typeof tempRoot !== 'string' || !tempRoot.startsWith('/'))
    return unavailable('Temporary files are not available on this host.');
  try {
    const file = await openArtifact(access.path, tempRoot, relative, () => true, access.fileSystem);
    try {
      signal.throwIfAborted();
      if (kind === 'image' || kind === 'video' || kind === 'pdf') {
        return {
          kind,
          src: { scope: 'temporary', path: relative },
          mimeType: MEDIA_TYPES[relative.toLowerCase().split('.').at(-1) ?? ''] ?? file.mimeType,
          ...(kind === 'video' && request.timeSeconds !== undefined ? { timeSeconds: request.timeSeconds } : {}),
        };
      }
      if (file.stat.size > AUTHOR_DOCUMENT_MAX_BYTES)
        return unavailable(`Document exceeds the ${AUTHOR_DOCUMENT_MAX_BYTES} byte preview limit.`);
      const bytes = await readArtifactBytes(file.handle, file.stat.size);
      signal.throwIfAborted();
      return await renderDocumentBytes(bytes, kind, request);
    } finally {
      await file.handle.close();
    }
  } catch (error) {
    if (signal.aborted)
      throw signal.reason instanceof Error ? signal.reason : new Error(String(signal.reason ?? 'Aborted'));
    return renderTemporaryError(error);
  }
}

async function renderDocumentBytes(
  bytes: Uint8Array,
  kind: Exclude<ReturnType<typeof authorKindForPath>, 'story-preview' | 'opaque' | 'image' | 'video' | 'pdf'>,
  request: AuthorPreviewRequest,
): Promise<AuthorRenderedPreview> {
  if (kind === 'text' || kind === 'markdown') {
    const language = languageOf(request.path, kind);
    return {
      kind: 'text',
      ...excerpt(bytes, capOf(request, AUTHOR_PREVIEW_TEXT_MAX_BYTES)),
      ...(language === undefined ? {} : { language }),
    };
  }
  if (kind === 'html') {
    const { text, truncated } = excerpt(bytes, capOf(request, AUTHOR_PREVIEW_HTML_MAX_BYTES));
    return { kind: 'html', html: text, truncated };
  }
  if (kind === 'csv') return csvTable(bytes);
  if (kind === 'xlsx') return await xlsxTable(bytes);
  if (kind === 'pptx') return await pptxTitles(bytes);
  return markdownTitles(bytes);
}

/** The built-in preview for a path, admitted and read exactly as Author's document routes do. */
export async function renderBuiltInPreview(
  access: AuthorPreviewDocumentAccess | undefined,
  request: AuthorPreviewRequest,
  signal: AbortSignal,
): Promise<AuthorRenderedPreview> {
  const kind = authorKindForPath(request.path);
  if (kind === 'story-preview' || kind === 'opaque') return unavailable(`No preview renders '${kind}' files yet.`);
  if (access === undefined) return unavailable('Author previews need a session.');
  if (request.path.startsWith(AUTHOR_TEMPORARY_PREFIX)) {
    return renderTemporaryPreview(request.path.slice(AUTHOR_TEMPORARY_PREFIX.length), kind, access, request, signal);
  }
  try {
    const source = await resolveDocument(
      access.cwd,
      request.path,
      access.sessionId,
      access.environment,
      access.fileSystem,
      { path: access.path, ...(access.guardedFiles ? { guardedFiles: access.guardedFiles } : {}), signal },
    );
    signal.throwIfAborted();
    if (kind === 'image' || kind === 'video' || kind === 'pdf') return mediaPreview(kind, source, access, request);
    const bytes = await readSource(source, access.workflowVisible, access.fileSystem);
    signal.throwIfAborted();
    return await renderDocumentBytes(bytes, kind, request);
  } catch (error) {
    if (signal.aborted)
      throw signal.reason instanceof Error ? signal.reason : new Error(String(signal.reason ?? 'Aborted'));
    return unavailable(error instanceof Error ? error.message : String(error));
  }
}

function assertRequest(request: AuthorPreviewRequest): void {
  if (typeof request !== 'object' || request === null) throw new Error('A preview request is required.');
  if (typeof request.path !== 'string' || request.path.length === 0) throw new Error('A preview request needs a path.');
  if (request.maxBytes !== undefined && (!Number.isInteger(request.maxBytes) || request.maxBytes < 1))
    throw new Error('Preview maxBytes must be a positive integer.');
  if (request.timeSeconds !== undefined && (!Number.isFinite(request.timeSeconds) || request.timeSeconds < 0))
    throw new Error('Preview timeSeconds must be a finite, non-negative number.');
}

const isPreview = (value: unknown): value is AuthorRenderedPreview =>
  typeof value === 'object' && value !== null && typeof (value as { kind?: unknown }).kind === 'string';

/** Plugin providers, newest first, ahead of the built-in renderer. */
export function createAuthorPreviewRenderer(options: AuthorPreviewRendererOptions): AuthorPreviewRenderer {
  const providers: AuthorPreviewProvider[] = [];
  const warned = new Set<string>();
  const warnOnce = (id: string, message: string) => {
    if (warned.has(id)) return;
    warned.add(id);
    options.warn(message);
  };
  const matches = (provider: AuthorPreviewProvider, path: string, type: string): boolean => {
    try {
      return provider.match(path, type) === true;
    } catch (error) {
      warnOnce(provider.id, `Author preview provider '${provider.id}' failed to match a path: ${String(error)}`);
      return false;
    }
  };

  return {
    async render(request, signal = new AbortController().signal) {
      assertRequest(request);
      if (signal.aborted)
        throw signal.reason instanceof Error ? signal.reason : new Error(String(signal.reason ?? 'Aborted'));
      const detached: AuthorPreviewRequest = { ...request };
      const type = options.typeForPath(request.path);
      // A snapshot, so a provider that disposes itself or another mid-render cannot skip one.
      for (const provider of [...providers].reverse()) {
        if (!matches(provider, request.path, type)) continue;
        try {
          const preview = await provider.render({ ...detached }, signal);
          if (isPreview(preview)) return preview;
          if (preview !== undefined)
            warnOnce(provider.id, `Author preview provider '${provider.id}' returned an invalid preview.`);
        } catch (error) {
          if (signal.aborted)
            throw signal.reason instanceof Error ? signal.reason : new Error(String(signal.reason ?? 'Aborted'));
          warnOnce(provider.id, `Author preview provider '${provider.id}' failed to render: ${String(error)}`);
        }
      }
      return await renderBuiltInPreview(options.access, detached, signal);
    },
    register(provider) {
      if (typeof provider !== 'object' || provider === null || !ID_PATTERN.test(String(provider.id)))
        throw new Error(`Invalid Author preview provider id '${String(provider?.id)}'.`);
      if (providers.some((existing) => existing.id === provider.id))
        throw new Error(`Author preview provider '${provider.id}' is already registered.`);
      if (typeof provider.match !== 'function' || typeof provider.render !== 'function')
        throw new Error(`Author preview provider '${provider.id}' needs match and render functions.`);
      // Detached, so a later change to the caller's object cannot rename or rematch a registered provider.
      const registered: AuthorPreviewProvider = {
        id: provider.id,
        match: (path, type) => provider.match(path, type),
        render: (request, signal) => provider.render(request, signal),
      };
      providers.push(registered);
      return {
        dispose() {
          const index = providers.indexOf(registered);
          if (index === -1) return;
          providers.splice(index, 1);
          warned.delete(registered.id);
        },
      };
    },
  };
}
