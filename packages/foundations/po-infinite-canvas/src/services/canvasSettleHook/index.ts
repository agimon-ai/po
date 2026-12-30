import type { PoHeadlessExecutionContext } from '@agimon-ai/po-core/headless';

import { CanvasFileError } from '../../dataTypes/CanvasFileError';
import { extractAskedCommentIds } from '../canvasService';
import {
  CANVAS_ASKED_MESSAGE_TYPE,
  type CanvasAskedBoard,
  type CanvasSettleHook,
  type CanvasSettleSource,
} from './type';

/** Short stable digest for request deduplication; not a security boundary. */
function digest(value: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

interface TrackedBoard {
  sha256?: string;
  revision?: string;
  recheckAt?: number;
  askedCommentIds?: string[];
}

const REMOVED_STATUSES = new Set([403, 404]);
const REMOVED_CODES = new Set([
  'ENOENT',
  'ENOTDIR',
  'EISDIR',
  'ELOOP',
  'EACCES',
  'EPERM',
  'not_found',
  'not_directory',
  'is_directory',
  'permission_denied',
  'invalid',
]);

function isAbortError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (!(error instanceof Error)) return false;
  return error.name === 'AbortError' || ('code' in error && error.code === 'ABORT_ERR');
}

function isRemovedError(error: unknown): boolean {
  if (error instanceof CanvasFileError) return REMOVED_STATUSES.has(error.status);
  if (error instanceof Error && 'code' in error) return REMOVED_CODES.has(String(error.code));
  return false;
}

/**
 * Warns once per distinct set when the agent settles while a board saved this session still has threads in
 * `asked`, the status that waits on Po. Reuses revision-bound unanswered thread summaries so unchanged boards do
 * not trigger full reads on settle. Deleted or revoked boards stop being tracked; transient errors and
 * cancellations keep tracking intact.
 */
export function createCanvasSettleHook(service: CanvasSettleSource): CanvasSettleHook {
  const tracked = new Map<string, TrackedBoard>();
  let warned = '';
  const unsubscribeSummary = service.subscribeSummary?.((summary) => {
    tracked.set(summary.path, {
      sha256: summary.sha256,
      recheckAt: Date.now() + 60_000,
      ...(summary.revision === undefined ? {} : { revision: summary.revision }),
      askedCommentIds: [...summary.askedCommentIds],
    });
  });
  const unsubscribe = service.subscribe((change) => {
    const existing = tracked.get(change.path);
    if (existing !== undefined && existing.sha256 === change.sha256) return;
    tracked.set(change.path, { sha256: change.sha256 });
  });
  const readAskedBoards = async (signal?: AbortSignal): Promise<{ boards: CanvasAskedBoard[]; transient: boolean }> => {
    const boards: CanvasAskedBoard[] = [];
    let transient = false;
    for (const path of [...tracked.keys()].sort()) {
      signal?.throwIfAborted();
      const entry = tracked.get(path);
      if (entry === undefined) continue;
      let currentRevision: string | undefined;
      if (service.readRevision !== undefined) {
        try {
          currentRevision = await service.readRevision(path, signal);
          if (tracked.get(path) !== entry) continue;
        } catch (error) {
          if (isAbortError(error, signal)) throw error;
          if (isRemovedError(error)) {
            if (tracked.get(path) === entry) tracked.delete(path);
          } else {
            transient = true;
          }
          continue;
        }
        if (
          currentRevision !== undefined &&
          entry.revision === currentRevision &&
          // An external writer may preserve size and timestamps. Bound reuse without polling.
          (entry.recheckAt ?? 0) > Date.now() &&
          entry.askedCommentIds !== undefined
        ) {
          if (entry.askedCommentIds.length) boards.push({ path, commentIds: [...entry.askedCommentIds] });
          continue;
        }
      }
      let read;
      try {
        read = await service.read(path, signal);
      } catch (error) {
        if (isAbortError(error, signal)) throw error;
        if (isRemovedError(error)) {
          if (tracked.get(path) === entry) tracked.delete(path);
        } else {
          transient = true;
        }
        continue;
      }
      const commentIds = extractAskedCommentIds(read.document);
      let verifiedRevision: string | undefined;
      if (service.readRevision !== undefined && currentRevision !== undefined) {
        try {
          const afterRevision = await service.readRevision(path, signal);
          if (afterRevision === currentRevision) verifiedRevision = afterRevision;
        } catch (error) {
          if (isAbortError(error, signal)) throw error;
          if (isRemovedError(error)) {
            if (tracked.get(path) === entry) tracked.delete(path);
            continue;
          }
          transient = true;
        }
      }
      if (tracked.get(path) !== entry) continue;
      tracked.set(read.path, {
        sha256: read.sha256,
        recheckAt: Date.now() + 60_000,
        ...(verifiedRevision === undefined ? {} : { revision: verifiedRevision }),
        askedCommentIds: commentIds,
      });
      if (commentIds.length) boards.push({ path: read.path, commentIds: [...commentIds] });
    }
    return { boards, transient };
  };
  const askedBoards = async (signal?: AbortSignal): Promise<CanvasAskedBoard[]> =>
    (await readAskedBoards(signal)).boards;
  const handle = async (_event: unknown, execution: PoHeadlessExecutionContext): Promise<void> => {
    const { boards, transient } = await readAskedBoards();
    const key = boards.map((board) => `${board.path}#${board.commentIds.join(',')}`).join('|');
    if (!key) {
      if (!transient) warned = '';
      return;
    }
    if (key === warned) return;
    warned = key;
    const lines = boards.map(
      (board) => `- ${board.path}: ${board.commentIds.length} unanswered (${board.commentIds.join(', ')})`,
    );
    await execution.session.admitMessage?.(
      {
        type: CANVAS_ASKED_MESSAGE_TYPE,
        text: [
          'Canvas threads the person asked Po about are still unanswered. Reply with canvas.reply, or tell the person why not:',
          ...lines,
        ].join('\n'),
        display: true,
        details: { boards },
      },
      'followUp',
      `po-infinite-canvas/asked/${digest(key)}`,
    );
  };
  return {
    hook: {
      name: 'infinite-canvas-warn-asked-threads',
      description: 'Warn when the agent settles while a board saved this session has unanswered asked threads.',
      event: 'agent_settled',
      handle,
    },
    askedBoards,
    dispose: () => {
      unsubscribeSummary?.();
      unsubscribe();
    },
  };
}
