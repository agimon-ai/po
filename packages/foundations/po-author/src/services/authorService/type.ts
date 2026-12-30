import type { PoHeadlessResource } from '@agimon-ai/po-core/headless';
import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';

import type {
  AuthorPreviewProvider,
  AuthorPreviewRequest,
  AuthorRenderedPreview,
} from '../../types/authorPreviewRender';
import type { AuthorOpenCanvas } from '../../types/webAuthor';
import type { AuthorCatalog } from '../authorCatalog/type';

export const PO_AUTHOR_SERVICE = 'po/author';

export interface AuthorCanvasType {
  /** Lowercase id `[a-z][a-z0-9-]{0,31}`; also the guide suffix. */
  readonly type: string;
  /** Pure, synchronous, edge-safe. Plugin types are checked before built-in kinds. */
  match(path: string): boolean;
  /** Disclosed while a canvas of this type is open. name must be `codemode-how-to-author-${type}`, kind 'skill'. */
  readonly guide?: PoHeadlessResource;
}

export interface AuthorOpenCanvasView {
  readonly alias: string;
  readonly path: string;
  readonly type: string;
}

export interface PoAuthorService extends AuthorCatalog {
  openCanvases(): readonly AuthorOpenCanvasView[];
  subscribe(listener: () => void): () => void;
  /** Throws on a bad id, a duplicate (including a built-in kind), or a bad guide name. */
  registerCanvasType(type: AuthorCanvasType): { dispose(): void };
  typeForPath(path: string): string;
  /**
   * A JSON-safe preview of a workspace or session artifact file. Plugin providers answer newest first, then the
   * built-in renderer. Throws on a malformed request or an abort; an unreadable file is `{ kind: 'unavailable' }`.
   */
  renderPreview(request: AuthorPreviewRequest, signal?: AbortSignal): Promise<AuthorRenderedPreview>;
  /** Throws on a bad or duplicate id. A provider that resolves `undefined` or throws passes to the next one. */
  registerPreviewProvider(provider: AuthorPreviewProvider): { dispose(): void };
}

/** The session's own handle: the public service plus the registry's publish callback. */
export interface AuthorService extends PoAuthorService {
  changed(canvases: readonly Omit<AuthorOpenCanvas, 'type'>[]): void;
  /** The guide a canvas type discloses: a plugin type's own resource, or only the name of a built-in guide. */
  guide(type: string): { readonly name: string; readonly resource?: PoHeadlessResource } | undefined;
}

export const PO_AUTHOR_CONTRACT = defineServiceContract<PoAuthorService>()('po/author', {
  scope: 'session',
  description: 'Author canvases: open, describe, call, and canvas types other plugins add.',
});
