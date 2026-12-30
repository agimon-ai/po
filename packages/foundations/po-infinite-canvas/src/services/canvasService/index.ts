import { listSessionFiles } from '@agimon-ai/po-agent/sessionFiles';
import type { AuthorPreviewRequest, AuthorRenderedPreview } from '@agimon-ai/po-author';
import type { AuditAction } from '@agimon-ai/po-core/serverPlugin';
import { BUILTIN_THEMES } from '@agimon-ai/po-theme';
import { Cause, Effect, Exit, Schema } from 'effect';

import {
  CANVAS_DEFAULT_DIRECTORY,
  CANVAS_FILE_SUFFIX,
  CANVAS_MAX_PREVIEW_NODES,
  CANVAS_PREVIEW_CONCURRENCY,
  CANVAS_PREVIEW_TIMEOUT_MS,
  CANVAS_SPACE_PREFIX,
  CANVAS_UNTITLED_TITLE,
} from '../../constants/infiniteCanvas';
import { CanvasFileError } from '../../dataTypes/CanvasFileError';
import { CanvasPreviewError } from '../../dataTypes/CanvasPreviewError';
import type { CanvasNode } from '../../schemas/canvasDocument';
import { exportBoardImage } from '../canvasExport';
import {
  createCanvasFile,
  readCanvasFile,
  readCanvasRevision,
  resolveCanvasLocation,
  saveArtifactPng,
  writeCanvasFile,
} from '../canvasFiles';
import type {
  CanvasBoardSummary,
  CanvasChange,
  CanvasMutationContext,
  CanvasServiceOperations,
  CanvasServiceOptions,
  PoInfiniteCanvasService,
} from './type';

const unavailable = (reason: string): AuthorRenderedPreview => ({ kind: 'unavailable', reason });
/** Names tried before a new board gives up: `name`, `name-2` ... `name-50`. */
const MAX_NEW_BOARD_NAMES = 50;
const MAX_TITLE_LENGTH = 200;
const MAX_REPOSITORY_BOARDS = 1000;

/** `Checkout flow!` becomes `checkout-flow`; a title with no letters or digits falls back to `untitled-board`. */
export function boardFileStem(title: string): string {
  const stem = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .slice(0, 60)
    .replace(/-+$/u, '');
  return stem || 'untitled-board';
}

/** What one node previews as: a request for `po/author`, or an answer that needs no file. */
export function nodePreviewPlan(node: CanvasNode): AuthorPreviewRequest | AuthorRenderedPreview {
  if (node.type === 'note') return { kind: 'text', text: node.text ?? '', truncated: false };
  const ref = node.ref;
  if (node.type === 'story') {
    if (ref?.capture === undefined)
      return unavailable(
        'Set ref.capture to a rendered image, such as the artifacts[].path design.componentVisual returns.',
      );
    if (ref.capture.startsWith(CANVAS_SPACE_PREFIX)) return unavailable('Space previews are not available yet.');
    return { path: ref.capture };
  }
  if (ref?.path === undefined) return unavailable('This node has no file to preview.');
  if (ref.path.startsWith(CANVAS_SPACE_PREFIX)) return unavailable('Space previews are not available yet.');
  return node.type === 'frame' && ref.timeSeconds !== undefined
    ? { path: ref.path, timeSeconds: ref.timeSeconds }
    : { path: ref.path };
}

/** Collect IDs of comment threads waiting on Po without cloning the board document. */
export function extractAskedCommentIds(document: unknown): string[] {
  if (typeof document !== 'object' || document === null || !('comments' in document)) return [];
  const comments = (document as { comments?: unknown }).comments;
  if (!Array.isArray(comments)) return [];
  const ids: string[] = [];
  for (const comment of comments) {
    if (
      typeof comment === 'object' &&
      comment !== null &&
      'status' in comment &&
      comment.status === 'asked' &&
      'id' in comment &&
      typeof comment.id === 'string'
    ) {
      ids.push(comment.id);
    }
  }
  return ids;
}

function assertPreviewActive(signal?: AbortSignal): void {
  if (signal?.aborted) {
    const reason: unknown = signal.reason;
    throw reason instanceof Error ? reason : new Error('Canvas preview was aborted.', { cause: reason });
  }
}

/** `po/infinite-canvas` for one session, with caller-aware mutators for the HTTP route. */
export function createCanvasOperations(options: CanvasServiceOptions): CanvasServiceOperations {
  const listeners = new Set<(change: CanvasChange) => void>();
  const summaryListeners = new Set<(summary: CanvasBoardSummary) => void>();
  const timeoutMs = options.previewTimeoutMs ?? CANVAS_PREVIEW_TIMEOUT_MS;
  const files = (signal?: AbortSignal) => ({ ...options.files, ...(signal ? { signal } : {}) });
  const readRevision = (path: string, signal?: AbortSignal): Promise<string | undefined> =>
    readCanvasRevision(files(signal), path);
  const captureRevision = async (path: string, signal?: AbortSignal): Promise<string | undefined> => {
    try {
      return await readRevision(path, signal);
    } catch (error) {
      // The save is committed. Let the next settle refresh missing metadata.
      options.logger.warn('Canvas revision unavailable after save.', error);
      return undefined;
    }
  };
  const notifySummary = async (path: string, sha256: string, document: unknown, signal?: AbortSignal) => {
    if (summaryListeners.size === 0) return;
    const revision = await captureRevision(path, signal);
    const summary: CanvasBoardSummary = {
      path,
      sha256,
      ...(revision === undefined ? {} : { revision }),
      askedCommentIds: extractAskedCommentIds(document),
    };
    for (const listener of summaryListeners) {
      try {
        listener(summary);
      } catch (error) {
        options.logger.warn('Canvas summary subscriber failed.', error);
      }
    }
  };
  const changed = (change: CanvasChange) => {
    for (const listener of listeners) {
      try {
        listener(change);
      } catch (error) {
        // The save already happened; notify the remaining subscribers.
        options.logger.warn('Canvas change subscriber failed.', error);
      }
    }
  };
  const recordAudit = async (
    savedPath: string,
    action: AuditAction,
    revisionRef: string | undefined,
    signal: AbortSignal | undefined,
    context: CanvasMutationContext | undefined,
    suffix?: '.png',
  ): Promise<void> => {
    const audit = options.auditTrail?.();
    if (audit === undefined) return;
    try {
      const location = await resolveCanvasLocation(files(signal), savedPath, suffix);
      // Temporary targets are excluded from audit history.
      if (location.kind === 'temporary') return;
      await audit.recordCommitted({
        resource: { kind: 'file', path: options.files.path.join(location.root, location.relative) },
        action,
        producer: 'po-infinite-canvas',
        mutationKey: context?.mutationKey ?? crypto.randomUUID(),
        ...(revisionRef === undefined ? {} : { revisionRef }),
        ...(context?.caller === undefined ? {} : { caller: context.caller }),
      });
    } catch (error) {
      // The save already committed; never fail or repeat it because audit recording failed.
      options.logger.warn('Canvas audit trail recording failed.', error);
    }
  };
  const createFor: CanvasServiceOperations['createFor'] = async (path, document, signal, context) => {
    const result = await createCanvasFile(files(signal), path, document);
    await notifySummary(result.path, result.sha256, document, signal);
    changed({ path: result.path, sha256: result.sha256 });
    await recordAudit(result.path, 'create', result.sha256, signal, context);
    return result;
  };
  const newBoardFor: CanvasServiceOperations['newBoardFor'] = async (title, signal, context) => {
    const name = title?.trim().slice(0, MAX_TITLE_LENGTH) || CANVAS_UNTITLED_TITLE;
    const folder = (options.directory?.() || CANVAS_DEFAULT_DIRECTORY).replace(/\/+$/u, '');
    const stem = boardFileStem(name);
    for (let index = 1; index <= MAX_NEW_BOARD_NAMES; index += 1) {
      const path = `${folder}/${index === 1 ? stem : `${stem}-${index}`}${CANVAS_FILE_SUFFIX}`;
      try {
        return await createFor(path, { version: 1, title: name, nodes: [], edges: [] }, signal, context);
      } catch (error) {
        // Exclusive create answers 409 for a taken name, so two people pressing New never share a file.
        if (!(error instanceof CanvasFileError && error.status === 409)) {
          throw error instanceof Error ? error : new Error('Could not create the board.', { cause: error });
        }
      }
    }
    throw new CanvasFileError({
      message: `Every name up to ${stem}-${MAX_NEW_BOARD_NAMES} is taken; give the board a title.`,
      status: 409,
    });
  };
  const writeFor: CanvasServiceOperations['writeFor'] = async (path, document, expectedSha256, signal, context) => {
    const result = await writeCanvasFile(files(signal), path, document, expectedSha256);
    await notifySummary(result.path, result.sha256, document, signal);
    changed({ path: result.path, sha256: result.sha256 });
    if (result.sha256 !== expectedSha256) await recordAudit(result.path, 'update', result.sha256, signal, context);
    return result;
  };
  const service: PoInfiniteCanvasService = {
    workspaceBoards: (signal) =>
      listSessionFiles(options.files.fileSystem, options.files.cwd, '', signal, {
        suffix: CANVAS_FILE_SUFFIX,
        limit: MAX_REPOSITORY_BOARDS,
      }),
    read: (path, signal) => readCanvasFile(files(signal), path),
    create: (path, document, signal) => createFor(path, document, signal),
    newBoard: (title, signal) => newBoardFor(title, signal),
    write: (path, document, expectedSha256, signal) => writeFor(path, document, expectedSha256, signal),
    async previews(path, nodeIds, signal) {
      assertPreviewActive(signal);
      const ids = [...new Set(nodeIds)];
      if (ids.length > CANVAS_MAX_PREVIEW_NODES)
        throw new CanvasFileError({
          message: `Ask for at most ${CANVAS_MAX_PREVIEW_NODES} node previews at once.`,
          status: 400,
        });
      const { document } = await readCanvasFile(files(signal), path);
      const nodes = new Map(document.nodes.map((node) => [node.id, node]));
      const author = options.author();
      const previews: Record<string, AuthorRenderedPreview> = Object.create(null);
      const one = (id: string): Effect.Effect<AuthorRenderedPreview> => {
        const node = nodes.get(id);
        if (node === undefined) return Effect.succeed(unavailable('No node has this id.'));
        const plan = nodePreviewPlan(node);
        if ('kind' in plan) return Effect.succeed(plan);
        if (author === undefined) return Effect.succeed(unavailable('Previews need po/author.'));
        return Effect.tryPromise({
          try: (inner) => author.renderPreview(plan, inner),
          catch: (cause) => new CanvasPreviewError({ cause }),
        }).pipe(
          Effect.orElseSucceed(() => unavailable('The preview could not be rendered.')),
          Effect.timeoutOrElse({
            duration: timeoutMs,
            orElse: () => Effect.succeed(unavailable('The preview took too long.')),
          }),
        );
      };
      assertPreviewActive(signal);
      const exit = await options.invocation.runExit(
        Effect.forEach(ids, one, { concurrency: CANVAS_PREVIEW_CONCURRENCY }),
        { signal },
      );
      assertPreviewActive(signal);
      if (Exit.isFailure(exit)) throw new Error('Canvas preview failed.', { cause: Cause.squash(exit.cause) });
      ids.forEach((id, index) => {
        previews[id] = exit.value[index]!;
      });
      return structuredClone(previews);
    },
    async exportImage({ outputPath, overwrite, ...request }, signal) {
      // No theme named: draw in the scheme the person sees, through the shipped theme of that scheme.
      const scheme = request.theme === undefined ? options.colorScheme?.() : undefined;
      const theme = scheme && BUILTIN_THEMES.find((entry) => entry.scheme === scheme)?.name;
      const image = await exportBoardImage(files(signal), options.capture?.(), theme ? { ...request, theme } : request);
      if (outputPath === undefined) return image;
      const bytes = Schema.decodeSync(Schema.Uint8ArrayFromBase64)(image.png);
      const { path: savedPath, action } = await saveArtifactPng(files(signal), outputPath, bytes, overwrite === true);
      if (action !== undefined) await recordAudit(savedPath, action, undefined, signal, undefined, '.png');
      return { ...image, savedPath };
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  return {
    service,
    createFor,
    newBoardFor,
    writeFor,
    readRevision,
    subscribeSummary(listener) {
      summaryListeners.add(listener);
      return () => summaryListeners.delete(listener);
    },
  };
}

/** `po/infinite-canvas` for one session: canvas files plus previews through `po/author`, and a change feed. */
export function createCanvasService(options: CanvasServiceOptions): PoInfiniteCanvasService {
  return createCanvasOperations(options).service;
}
