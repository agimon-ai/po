import type { AuthorRenderedPreview, PoAuthorService } from '@agimon-ai/po-author';
import type { PoApiCaller } from '@agimon-ai/po-core/packageApi';
import type { PoPageCaptureService } from '@agimon-ai/po-core/platform';
import type { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { type AuditTrailService, defineServiceContract } from '@agimon-ai/po-core/serverPlugin';

import type { CanvasExportImage, CanvasExportRequest } from '../canvasExport';
import type { CanvasFileContext, CanvasReadResult, CanvasWriteResult } from '../canvasFiles/type';

export const PO_INFINITE_CANVAS_SERVICE = 'po/infinite-canvas';

/** A board saved through this service. */
export interface CanvasChange {
  path: string;
  sha256: string;
}

/** Revision-bound summary of unanswered `asked` threads for a saved board. */
export interface CanvasBoardSummary {
  path: string;
  sha256: string;
  /** Trustworthy file metadata revision token when available; absent forces a full read on next check. */
  revision?: string;
  /** IDs of comment threads currently in `asked` status. */
  askedCommentIds: string[];
}

export interface PoInfiniteCanvasService {
  /** Lists workspace boards without including session artifacts or scratch files. */
  workspaceBoards(signal: AbortSignal): Promise<string[]>;
  /** Read and validate a `*.canvas.json` board in the workspace or at `artifact:<path>`. */
  read(path: string, signal?: AbortSignal): Promise<CanvasReadResult>;
  /** Create a new board, validated as a `CanvasDocument`; 409 when the file already exists. */
  create(path: string, document: unknown, signal?: AbortSignal): Promise<CanvasWriteResult>;
  /**
   * Create an empty board in the `canvas.directory` folder (default `artifact:canvas`), named after the title with
   * `-2`, `-3` and so on added until the name is free.
   */
  newBoard(title?: string, signal?: AbortSignal): Promise<CanvasWriteResult>;
  /** Replace a board, validated as a `CanvasDocument`, only while it still has `expectedSha256`; 409 when it changed elsewhere. */
  write(path: string, document: unknown, expectedSha256: string, signal?: AbortSignal): Promise<CanvasWriteResult>;
  /**
   * Previews for up to 50 node ids, rendered through `po/author`. A node that fails, times out, or has nothing to show
   * answers `{ kind: 'unavailable' }` without failing the rest.
   */
  previews(
    path: string,
    nodeIds: readonly string[],
    signal?: AbortSignal,
  ): Promise<Record<string, AuthorRenderedPreview>>;
  /**
   * Render the board, `nodeIds`, or an `area` to PNG through the host's page capturer, without the board open. Saves at
   * `artifact:<path>.png` when `outputPath` is set (409 on an existing file unless `overwrite`); 503 without a capturer.
   */
  exportImage(
    request: CanvasExportRequest & { outputPath?: string; overwrite?: boolean },
    signal?: AbortSignal,
  ): Promise<CanvasExportImage & { savedPath?: string }>;
  /** Called after every create or write through this service. */
  subscribe(listener: (change: CanvasChange) => void): () => void;
}

export interface CanvasServiceOptions {
  invocation: typeof PoInvocation.Service;
  logger: { warn(message: string, error: unknown): void };
  /** The session's file context; each call adds its own signal. */
  files: Omit<CanvasFileContext, 'signal'>;
  /** The session's `po/author`, when mounted; previews answer `unavailable` without it. */
  author: () => PoAuthorService | undefined;
  /** The configured `canvas.directory`, read on each new board so a config reload applies. */
  directory?: () => string | undefined;
  previewTimeoutMs?: number;
  /** The host's page capturer, when one is bound; image export answers 503 without it. */
  capture?: () => PoPageCaptureService | undefined;
  /** The scheme the person sees; image export uses it when the caller names no theme. */
  colorScheme?: () => 'light' | 'dark' | undefined;
  /** Optional audit trail recorder, resolved lazily when `po/audit-trail` is mounted. */
  auditTrail?: () => AuditTrailService | undefined;
}

/** Optional attribution and deduplication context passed by trusted callers such as the HTTP route. */
export interface CanvasMutationContext {
  caller?: PoApiCaller | null;
  mutationKey?: string;
}

/** Session canvas service paired with caller-aware mutators for the HTTP route. */
export interface CanvasServiceOperations {
  service: PoInfiniteCanvasService;
  createFor(
    path: string,
    document: unknown,
    signal?: AbortSignal,
    context?: CanvasMutationContext,
  ): Promise<CanvasWriteResult>;
  newBoardFor(title?: string, signal?: AbortSignal, context?: CanvasMutationContext): Promise<CanvasWriteResult>;
  writeFor(
    path: string,
    document: unknown,
    expectedSha256: string,
    signal?: AbortSignal,
    context?: CanvasMutationContext,
  ): Promise<CanvasWriteResult>;
  /** Check current access and return a trustworthy file revision token when available. */
  readRevision(path: string, signal?: AbortSignal): Promise<string | undefined>;
  /** Called after every create or write with the revision-bound unanswered thread summary. */
  subscribeSummary(listener: (summary: CanvasBoardSummary) => void): () => void;
}

export const PO_INFINITE_CANVAS_CONTRACT = defineServiceContract<PoInfiniteCanvasService>()(
  PO_INFINITE_CANVAS_SERVICE,
  {
    scope: 'session',
    description: 'Infinite canvas boards (*.canvas.json): read, create, SHA-guarded write, node previews, and changes.',
  },
);
