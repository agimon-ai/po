import {
  apiResponse,
  type ApiRoutes,
  createApiClient,
  encodeBase64,
  nativeApiTransport,
  type SlotDeclaration,
  sessionApiAddress,
  type WebPluginSlotProps,
  t,
} from '@agimon-ai/po-core/native';
import { boundedFileSource, readMediaBytes } from '@agimon-ai/po-native-components';

import { api } from '../../../../../../generated/client.native';
import {
  CANVAS_ARTIFACT_PREFIX,
  CANVAS_FILE_SUFFIX,
  CANVAS_MAX_PREVIEW_NODES,
  CANVAS_TEMPORARY_PREFIX,
} from '../../../../../constants/infiniteCanvas';
import { CanvasMediaTooLarge, CanvasNativeApiError } from '../../../../../dataTypes/canvasNativeApiErrors';
import {
  type CanvasBoardDocument,
  type CanvasBoardNode,
  isCanvasRelativePath,
  isCanvasReferencePath,
} from '../../../../../types/canvasBoard';
import {
  canvasTemporaryFailureReason,
  type CanvasNodePreview,
  type CanvasPreviewSummary,
  previewSummary,
} from './canvasView';

/**
 * The phone board's session calls: read, SHA-guarded write, batched previews, preview media, and Author's open
 * action. The native twin of canvasBoardApi.ts and authorBridge.ts, since a native file may import po-core/native only.
 *
 * DESIGN PATTERNS:
 * - One small interface the panel takes, so tests hand it a fake instead of a server.
 * - Duck-typed slot and route copies for po-author and po-artifact, which this package cannot import.
 */

export interface CanvasNativeLoaded {
  document: CanvasBoardDocument;
  sha256: string;
  writable: boolean;
}

export interface CanvasNativeMedia {
  scope: 'workspace' | 'artifacts' | 'temporary';
  path: string;
}

export function sourceFor(path: string): CanvasNativeMedia | undefined {
  if (path.startsWith(CANVAS_TEMPORARY_PREFIX))
    return { scope: 'temporary', path: path.slice(CANVAS_TEMPORARY_PREFIX.length) };
  if (path.startsWith(CANVAS_ARTIFACT_PREFIX))
    return { scope: 'artifacts', path: path.slice(CANVAS_ARTIFACT_PREFIX.length) };
  return isCanvasRelativePath(path) ? { scope: 'workspace', path } : undefined;
}

/** Keep the original HTML preview for inspection and its excerpt for failed reads or image decoding. */
export function nativePreviewSummary(node: CanvasBoardNode, preview?: CanvasNodePreview): CanvasPreviewSummary {
  const summary = previewSummary(node, preview);
  const capture = node.ref?.capture;
  if (
    preview?.kind !== 'html' ||
    !capture ||
    !/\.(?:png|jpe?g|gif|webp)$/iu.test(capture) ||
    !isCanvasReferencePath(capture)
  )
    return summary;
  const source = sourceFor(capture);
  return source ? { ...summary, media: { ...source, kind: 'image' } } : summary;
}

export interface CanvasNativeBatchOptions {
  /** Called immediately as each 50-node batch completes so fast cards render without waiting on slow or failed batches. */
  onBatch?: (batch: Record<string, CanvasNodePreview>) => void;
  /** Maximum concurrent preview batch requests (defaults to 2 so server worker load stays bounded). */
  concurrency?: number;
}

export interface CanvasNativeApi {
  read(path: string, signal?: AbortSignal): Promise<CanvasNativeLoaded>;
  write(path: string, document: CanvasBoardDocument, expectedSha256: string): Promise<{ sha256: string }>;
  /** Writes a board that does not exist yet; 409 when it does. */
  create(path: string, document: CanvasBoardDocument): Promise<{ sha256: string }>;
  /** Callers pass at most 50 ids; `nativePreviewsInBatches` splits larger sets. */
  previews(path: string, nodeIds: readonly string[], signal?: AbortSignal): Promise<Record<string, CanvasNodePreview>>;
  searchFiles?: (query: string, signal: AbortSignal) => Promise<string[]>;
  /** A `data:` URI for an image preview. */
  media(source: CanvasNativeMedia, signal: AbortSignal): Promise<string>;
}

type Result<T> = { ok: true; data: T } | { ok: false; status: number; error: string };

function unwrap<T>(result: Result<T>, action: string): T {
  if (result.ok) return result.data;
  throw new CanvasNativeApiError({
    message: result.error || `Could not ${action} the board (${result.status}).`,
    status: result.status,
  });
}

/** Phone previews stay small; a larger image shows the typed placeholder instead. */
const MAX_MEDIA_BYTES = 4 * 1024 * 1024;

/** po-artifact's guarded read routes, restated because this package cannot import it. */
const artifactApi = createApiClient(
  {
    content: { method: 'GET', path: '/content', query: ['scope', 'path'], raw: true },
    list: {
      method: 'GET',
      path: '/',
      query: ['scope'],
      response: apiResponse<{ items: { path: string; modifiedAt: number }[] }>(),
    },
  } as const satisfies ApiRoutes,
  {
    scopes: ['session'] as const,
    basePath: 'artifacts',
    transport: nativeApiTransport,
    sessionAddress: sessionApiAddress,
  },
);

/** Lists session artifact (`artifact:<path>`) or temporary (`temporary:<path>`) paths for Add Card suggestions. */
export async function listNativeScopedPaths(
  sessionId: string,
  scope: 'artifacts' | 'temporary',
  signal?: AbortSignal,
): Promise<string[]> {
  const result = await artifactApi.session(sessionId).list({ query: { scope }, ...(signal ? { signal } : {}) });
  if (!result.ok) return [];
  const prefix = scope === 'temporary' ? CANVAS_TEMPORARY_PREFIX : CANVAS_ARTIFACT_PREFIX;
  return [...result.data.items]
    .sort((left, right) => right.modifiedAt - left.modifiedAt)
    .map((item) => `${prefix}${item.path}`);
}

async function canvasFileSource(sessionId: string, source: CanvasNativeMedia, signal: AbortSignal) {
  const client = api.session(sessionId);
  return boundedFileSource(
    source.path,
    async (headers, inner) => {
      const result =
        source.scope === 'artifacts' || source.scope === 'temporary'
          ? await artifactApi
              .session(sessionId)
              .content({ query: { scope: source.scope, path: source.path }, headers, signal: inner })
          : await client.file({ query: { path: source.path }, headers, signal: inner });
      if ((!result.ok && result.status !== 416) || !result.response) {
        throw new CanvasNativeApiError({
          message: (!result.ok && result.error) || 'Preview media could not be loaded.',
          status: result.status,
        });
      }
      return result.response;
    },
    signal,
  );
}

/** Fetches one scoped media file's bounded bytes for on-demand inspect preview. */
export async function fetchNativeCanvasMediaBytes(
  sessionId: string,
  source: CanvasNativeMedia,
  maxBytes: number,
  signal: AbortSignal,
): Promise<{ data: string; mimeType: string; size: number }> {
  const file = await canvasFileSource(sessionId, source, signal);
  if (file.size > maxBytes) throw new CanvasMediaTooLarge({ file: file });
  const media = await readMediaBytes(file, maxBytes, signal);
  return { data: encodeBase64(media.bytes), mimeType: media.mimeType, size: media.bytes.byteLength };
}

/** Read at most one range of UTF-8 HTML for the host's isolated file renderer. */
export async function fetchNativeCanvasHtml(sessionId: string, source: CanvasNativeMedia, signal: AbortSignal) {
  const file = await canvasFileSource(sessionId, source, signal);
  const count = Math.min(file.size, 1024 * 1024);
  return count ? new TextDecoder().decode(await file.read(0, count, signal)) : '';
}

/** The live API for one session. */
export function nativeCanvasApi(sessionId: string): CanvasNativeApi {
  const client = api.session(sessionId);
  return {
    async read(path, signal) {
      const data = unwrap(await client.document({ query: { path }, ...(signal ? { signal } : {}) }), 'open');
      return { document: data.document as CanvasBoardDocument, sha256: data.sha256, writable: data.writable };
    },
    async write(path, document, expectedSha256) {
      return unwrap(await client.write({ body: { path, document, expectedSha256 } }), 'save');
    },
    async create(path, document) {
      return unwrap(await client.create({ body: { path, document } }), 'create');
    },
    async previews(path, nodeIds, signal) {
      return unwrap(await client.previews({ body: { path, nodeIds }, ...(signal ? { signal } : {}) }), 'preview')
        .previews as Record<string, CanvasNodePreview>;
    },
    async searchFiles(query, signal) {
      return unwrap(await client.files({ query: { q: query }, signal }), 'search').files;
    },
    async media(source, signal) {
      const media = await fetchNativeCanvasMediaBytes(sessionId, source, MAX_MEDIA_BYTES, signal);
      return `data:${media.mimeType};base64,${media.data}`;
    },
  };
}

/** Claim a sibling atomically. A collision is the only failure that permits trying another name. */
export async function saveNativeBoardCopy(api: CanvasNativeApi, path: string, document: CanvasBoardDocument) {
  const stem = path.slice(0, -CANVAS_FILE_SUFFIX.length);
  for (let attempt = 1; attempt <= 50; attempt += 1) {
    const copy = `${stem}-copy${attempt === 1 ? '' : `-${attempt}`}${CANVAS_FILE_SUFFIX}`;
    try {
      await api.create(copy, document);
      return copy;
    } catch (reason) {
      if (!(reason instanceof CanvasNativeApiError) || reason.status !== 409)
        throw reason instanceof Error ? reason : new Error(String(reason), { cause: reason });
    }
  }
  throw new CanvasNativeApiError({ message: 'Every copy name up to 50 is taken.', status: 409 });
}

const DEFAULT_BATCH_CONCURRENCY = 2;

/**
 * Ask for previews 50 nodes at a time with bounded concurrency, publishing each
 * completed batch via `onBatch` immediately and isolating individual batch failures.
 */
export async function nativePreviewsInBatches(
  canvasApi: CanvasNativeApi,
  path: string,
  nodeIds: readonly string[],
  signal?: AbortSignal,
  options?: CanvasNativeBatchOptions,
): Promise<Record<string, CanvasNodePreview>> {
  const batches: string[][] = [];
  for (let start = 0; start < nodeIds.length; start += CANVAS_MAX_PREVIEW_NODES)
    batches.push(nodeIds.slice(start, start + CANVAS_MAX_PREVIEW_NODES));
  if (batches.length === 0) return {};
  const merged: Record<string, CanvasNodePreview> = {};
  const concurrency = Math.max(1, options?.concurrency ?? DEFAULT_BATCH_CONCURRENCY);
  let cursor = 0;
  const runWorker = async () => {
    while (cursor < batches.length) {
      signal?.throwIfAborted();
      const batch = batches[cursor]!;
      cursor += 1;
      try {
        const answer = await canvasApi.previews(path, batch, signal);
        if (signal?.aborted) return;
        Object.assign(merged, answer);
        options?.onBatch?.(answer);
      } catch (reason) {
        if (signal?.aborted) {
          throw reason instanceof Error ? reason : new Error('Preview batch aborted.', { cause: reason });
        }
        const status = reason instanceof CanvasNativeApiError ? reason.status : undefined;
        const message =
          status === undefined || status === 0
            ? canvasTemporaryFailureReason(0, t)
            : t('infiniteCanvas.ui.previewBatchFailed', 'Preview could not be loaded.');
        const fallback: Record<string, CanvasNodePreview> = {};
        for (const id of batch) fallback[id] = { kind: 'unavailable', reason: message };
        Object.assign(merged, fallback);
        options?.onBatch?.(fallback);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, batches.length) }, () => runWorker()));
  return merged;
}

type OpenableTab = Parameters<WebPluginSlotProps['openTransientTab']>[0];

/** Author's `author.open-source` slot, declared by duck type as po-artifact's authorSourceAction does. */
interface AuthorSourceAction {
  version: 1;
  createTab(input: { sessionId: string; path: string }): OpenableTab;
  /** Opens files a plugin canvas type claims, even kinds the phone cannot mark up itself. */
  createCanvasTab?(
    input: { sessionId: string; path: string },
    slotData: WebPluginSlotProps['slotData'],
  ): OpenableTab | undefined;
}

export const nativeAuthorSourceSlot: SlotDeclaration<AuthorSourceAction> = {
  slot: 'author.open-source',
  parse(input) {
    if (typeof input !== 'object' || input === null) return null;
    const action = input as Partial<AuthorSourceAction>;
    return action.version === 1 && typeof action.createTab === 'function' ? (action as AuthorSourceAction) : null;
  },
};

/** Opens `path` in a full Author tab, Canvas tab, or scoped read-only preview for `temporary:` files. */
export function openInAuthorNative(props: WebPluginSlotProps, path: string): string | undefined {
  if (props.sessionId === null) return t('infiniteCanvas.ui.openSessionToView', 'Open a session to view this file.');
  const action = props.slotData?.(nativeAuthorSourceSlot)?.[0]?.data;
  if (path.startsWith(CANVAS_TEMPORARY_PREFIX)) {
    const canvasTab = action?.createCanvasTab?.({ sessionId: props.sessionId, path }, props.slotData);
    if (canvasTab !== undefined) {
      props.openTransientTab(canvasTab);
      return undefined;
    }
    const previewTab = props.fileTabFor(path);
    if (previewTab !== undefined) {
      props.openTransientTab(previewTab);
      return undefined;
    }
    return t('infiniteCanvas.ui.tempCannotOpen', 'Temporary file cannot be opened on this device.');
  }
  if (action === undefined)
    return t('infiniteCanvas.ui.authorNotInstalled', 'Author is not installed on this computer.');
  try {
    const input = { sessionId: props.sessionId, path };
    props.openTransientTab(action.createCanvasTab?.(input, props.slotData) ?? action.createTab(input));
    return undefined;
  } catch {
    // Author refuses some paths, such as absolute or `..` ones; its own wording is not for the person.
    return t('infiniteCanvas.ui.couldNotOpenInAuthor', 'Po could not open this card in Author.');
  }
}
