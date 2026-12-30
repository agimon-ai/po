import type { AuthorRenderedPreview } from '@agimon-ai/po-author';
import type { ApiResponseOf, ApiRoutes } from '@agimon-ai/po-core/web';

import type { CanvasDocument } from '../schemas/canvasDocument';

export interface CanvasDocumentView {
  path: string;
  kind: 'workspace' | 'artifact' | 'temporary';
  document: CanvasDocument;
  sha256: string;
  writable: boolean;
}

export interface CanvasSavedView {
  path: string;
  sha256: string;
}

/**
 * This package's session routes, as data. The build reads the scope and base path off
 * `src/extensions/workspaces/sessions/(backend)/api/infinite-canvas/`.
 */
export const routes = {
  boards: {
    method: 'GET',
    path: '/boards',
    response: undefined as unknown as ApiResponseOf<{ boards: string[] }>,
  },
  document: {
    method: 'GET',
    path: '/document',
    query: ['path'],
    response: undefined as unknown as ApiResponseOf<CanvasDocumentView>,
  },
  /** Body: `{ path, document }`. 409 when the file exists. */
  create: {
    method: 'POST',
    path: '/document/create',
    response: undefined as unknown as ApiResponseOf<CanvasSavedView>,
  },
  /** Body: `{ title? }`. An empty board in the configured `canvas.directory`, under a free name. */
  newBoard: {
    method: 'POST',
    path: '/document/new',
    response: undefined as unknown as ApiResponseOf<CanvasSavedView>,
  },
  /** Body: `{ path, document, expectedSha256 }`. 409 when the board changed elsewhere. */
  write: { method: 'PUT', path: '/document', response: undefined as unknown as ApiResponseOf<CanvasSavedView> },
  /** Body: `{ path, nodeIds }`, at most 50 ids. */
  previews: {
    method: 'POST',
    path: '/previews',
    response: undefined as unknown as ApiResponseOf<{ previews: Record<string, AuthorRenderedPreview> }>,
  },
  /** The host's own session file route: media preview bytes load through it, never through this package. */
  file: { method: 'GET', path: '/file', query: ['path'], host: true, raw: true },
  /** The host's session file search: up to 50 workspace paths containing `q`, skipping what the root `.gitignore` ignores. */
  files: {
    method: 'GET',
    path: '/plugins/files/',
    query: ['q'],
    host: true,
    response: undefined as unknown as ApiResponseOf<{ files: string[] }>,
  },
} as const satisfies ApiRoutes;
