import { api } from '../../../../../../generated/client';
import { CANVAS_FILE_SUFFIX, CANVAS_MAX_PREVIEW_NODES } from '../../../../../constants/infiniteCanvas';
import { CanvasApiError } from '../../../../../dataTypes/CanvasApiError';
import type { CanvasBoardDocument } from '../../../../../types/canvasBoard';
import type { CanvasNodePreview } from './canvasView';

/**
 * The board's session API calls, as one small interface the panel takes, so
 * tests and stories can hand it a fake instead of a server.
 */

export interface CanvasLoaded {
  document: CanvasBoardDocument;
  sha256: string;
  writable: boolean;
}

export interface CanvasBoardApi {
  read(path: string, signal?: AbortSignal): Promise<CanvasLoaded>;
  create(path: string, document: CanvasBoardDocument, signal?: AbortSignal): Promise<{ sha256: string }>;
  write(
    path: string,
    document: CanvasBoardDocument,
    expectedSha256: string,
    signal?: AbortSignal,
  ): Promise<{ sha256: string }>;
  /** At most 50 ids per call; `previewsInBatches` splits larger sets. */
  previews(path: string, nodeIds: readonly string[], signal?: AbortSignal): Promise<Record<string, CanvasNodePreview>>;
  /** Whether the host file search lists exactly this workspace path; it caps at 50 matches and skips ignored files, so `false` only warns. */
  fileExists?(path: string, signal?: AbortSignal): Promise<boolean>;
  /** Workspace file paths matching `query`, folders left out; the host search stops at 50 and skips ignored files. A plain function, safe to pass around unbound. */
  searchFiles?: (query: string, signal?: AbortSignal) => Promise<string[]>;
}

type Result<T> = { ok: true; data: T } | { ok: false; status: number; error: string };

function unwrap<T>(result: Result<T>, action: string): T {
  if (result.ok) return result.data;
  throw new CanvasApiError({
    message: result.error || `Could not ${action} the board (${result.status}).`,
    status: result.status,
  });
}

/** The live API for one session. */
export function sessionCanvasApi(sessionId: string): CanvasBoardApi {
  const client = api.session(sessionId);
  const searchFiles = async (query: string, signal?: AbortSignal) =>
    unwrap(await client.files({ query: { q: query }, signal }), 'search').files.filter((path) => !path.endsWith('/'));
  return {
    async read(path, signal) {
      const data = unwrap(await client.document({ query: { path }, signal }), 'open');
      return { document: data.document as CanvasBoardDocument, sha256: data.sha256, writable: data.writable };
    },
    async create(path, document, signal) {
      return unwrap(await client.create({ body: { path, document }, signal }), 'create');
    },
    async write(path, document, expectedSha256, signal) {
      return unwrap(await client.write({ body: { path, document, expectedSha256 }, signal }), 'save');
    },
    async previews(path, nodeIds, signal) {
      return unwrap(await client.previews({ body: { path, nodeIds }, signal }), 'preview').previews;
    },
    async fileExists(path, signal) {
      return (await searchFiles(path, signal)).includes(path);
    },
    searchFiles,
  };
}

/** Finding and starting boards, for the Artifacts section. */
export interface CanvasBoardsApi {
  /** Workspace paths ending in `.canvas.json`; the host search stops at 50. */
  workspaceBoards(signal?: AbortSignal): Promise<string[]>;
  /** An empty board in the configured `canvas.directory`; resolves to its path. */
  newBoard(signal?: AbortSignal): Promise<string>;
}

export function sessionCanvasBoardsApi(sessionId: string): CanvasBoardsApi {
  const client = api.session(sessionId);
  return {
    async workspaceBoards(signal) {
      const data = unwrap(await client.files({ query: { q: CANVAS_FILE_SUFFIX }, signal }), 'list');
      return data.files.filter((path) => path.endsWith(CANVAS_FILE_SUFFIX));
    },
    async newBoard(signal) {
      return unwrap(await client.newBoard({ body: {}, signal }), 'create').path;
    },
  };
}

/** Ask for previews 50 nodes at a time and merge the answers. */
export async function previewsInBatches(
  canvasApi: CanvasBoardApi,
  path: string,
  nodeIds: readonly string[],
  signal?: AbortSignal,
): Promise<Record<string, CanvasNodePreview>> {
  const batches: string[][] = [];
  for (let start = 0; start < nodeIds.length; start += CANVAS_MAX_PREVIEW_NODES)
    batches.push(nodeIds.slice(start, start + CANVAS_MAX_PREVIEW_NODES));
  const answers = await Promise.all(batches.map((batch) => canvasApi.previews(path, batch, signal)));
  return Object.assign({}, ...answers) as Record<string, CanvasNodePreview>;
}

const MAX_COPY_NAMES = 20;

/** Write `document` beside `path` as `<name>-copy`, then `-copy-2` and on, skipping names already taken; resolves to the new path. */
export async function saveBoardCopy(
  canvasApi: CanvasBoardApi,
  path: string,
  document: CanvasBoardDocument,
): Promise<string> {
  const stem = path.endsWith(CANVAS_FILE_SUFFIX) ? path.slice(0, -CANVAS_FILE_SUFFIX.length) : path;
  for (let attempt = 1; attempt <= MAX_COPY_NAMES; attempt += 1) {
    const copy = `${stem}-copy${attempt === 1 ? '' : `-${attempt}`}${CANVAS_FILE_SUFFIX}`;
    try {
      await canvasApi.create(copy, document);
      return copy;
    } catch (error) {
      if (!(error instanceof CanvasApiError) || error.status !== 409) throw error;
    }
  }
  throw new CanvasApiError({ message: `Every copy name up to ${MAX_COPY_NAMES} is taken.`, status: 409 });
}
