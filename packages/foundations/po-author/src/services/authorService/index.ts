import type { PoHeadlessResource } from '@agimon-ai/po-core/headless';

import type { AuthorCanvasView } from '../../types/author';
import { authorKindForPath, type AuthorDocumentKind } from '../../types/authorKind';
import type { AuthorOpenCanvas } from '../../types/webAuthor';
import type { AuthorCatalog } from '../authorCatalog/type';
import { authorLogger } from '../authorLogger';
import { createAuthorPreviewRenderer } from '../authorPreviewRender';
import type { AuthorPreviewDocumentAccess } from '../authorPreviewRender/type';
import type { AuthorCanvasType, AuthorOpenCanvasView, AuthorService } from './type';

const TYPE_PATTERN = /^[a-z][a-z0-9-]{0,31}$/u;
const GUIDE_PREFIX = 'codemode-how-to-author-';

/** Built-in kinds, and whether each ships a guide; kinds without capabilities of their own have none. */
const BUILT_IN_GUIDES: Readonly<Record<AuthorDocumentKind, boolean>> = {
  text: true,
  markdown: true,
  html: true,
  slides: true,
  csv: true,
  xlsx: true,
  pptx: true,
  image: true,
  'story-preview': true,
  video: false,
  pdf: false,
  opaque: false,
};

const isBuiltIn = (type: string): type is AuthorDocumentKind => Object.hasOwn(BUILT_IN_GUIDES, type);

export interface AuthorServiceOptions {
  /** Reports a plugin `match` or preview provider that threw, once per type or provider. */
  warn?: (message: string) => void;
  /** The session's document admission for built-in previews; without it they are `unavailable`. */
  preview?: AuthorPreviewDocumentAccess;
}

/** Wraps the session catalog with the open canvases and the canvas types other plugins add. */
export function createAuthorService(catalog: AuthorCatalog, options: AuthorServiceOptions = {}): AuthorService {
  const warn = options.warn ?? ((message: string) => authorLogger.warn(message));
  // Registration order is match order.
  const types: AuthorCanvasType[] = [];
  const warned = new Set<string>();
  const listeners = new Set<() => void>();
  let canvases: readonly Omit<AuthorOpenCanvas, 'type'>[] = [];
  const notify = () => {
    for (const listener of listeners) listener();
  };

  const matches = (entry: AuthorCanvasType, path: string): boolean => {
    try {
      return entry.match(path) === true;
    } catch (error) {
      if (!warned.has(entry.type)) {
        warned.add(entry.type);
        warn(`Author canvas type '${entry.type}' failed to match a path: ${String(error)}`);
      }
      return false;
    }
  };
  const typeForPath = (path: string): string =>
    types.find((entry) => matches(entry, path))?.type ?? authorKindForPath(path);
  const guideFor = (type: string): { readonly name: string; readonly resource?: PoHeadlessResource } | undefined => {
    const plugin = types.find((entry) => entry.type === type);
    if (plugin !== undefined) return plugin.guide && { name: plugin.guide.name, resource: plugin.guide };
    return isBuiltIn(type) && BUILT_IN_GUIDES[type] ? { name: `${GUIDE_PREFIX}${type}` } : undefined;
  };
  const previews = createAuthorPreviewRenderer({
    ...(options.preview === undefined ? {} : { access: options.preview }),
    typeForPath,
    warn,
  });
  const withType = (view: AuthorCanvasView): AuthorCanvasView => {
    const type = typeForPath(view.path);
    const guide = guideFor(type)?.name;
    return { ...view, type, ...(guide === undefined ? {} : { guide }) };
  };

  return {
    open: (path, signal, alias) => catalog.open(path, signal, alias),
    async describe(signal, alias) {
      const snapshot = await catalog.describe(signal, alias);
      return snapshot.canvases === undefined ? snapshot : { ...snapshot, canvases: snapshot.canvases.map(withType) };
    },
    execute: (input, signal) => catalog.execute(input, signal),
    openCanvases: (): readonly AuthorOpenCanvasView[] =>
      canvases.map(({ alias, path }) => ({ alias, path, type: typeForPath(path) })),
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    registerCanvasType(entry) {
      if (!TYPE_PATTERN.test(entry.type)) throw new Error(`Invalid Author canvas type '${entry.type}'.`);
      if (isBuiltIn(entry.type) || types.some((existing) => existing.type === entry.type))
        throw new Error(`Author canvas type '${entry.type}' is already registered.`);
      if (typeof entry.match !== 'function')
        throw new Error(`Author canvas type '${entry.type}' needs a match function.`);
      if (
        entry.guide !== undefined &&
        (entry.guide.name !== `${GUIDE_PREFIX}${entry.type}` || entry.guide.kind !== 'skill')
      )
        throw new Error(
          `Author canvas type '${entry.type}' needs a 'skill' guide named '${GUIDE_PREFIX}${entry.type}'.`,
        );
      // Detached, so a later change to the caller's object cannot rename or rematch a registered type.
      const registered: AuthorCanvasType = {
        type: entry.type,
        match: (path) => entry.match(path),
        ...(entry.guide === undefined ? {} : { guide: entry.guide }),
      };
      types.push(registered);
      notify();
      return {
        dispose() {
          const index = types.indexOf(registered);
          if (index === -1) return;
          types.splice(index, 1);
          warned.delete(registered.type);
          notify();
        },
      };
    },
    typeForPath,
    renderPreview: (request, signal) => previews.render(request, signal),
    registerPreviewProvider: (provider) => previews.register(provider),
    guide: guideFor,
    changed(next) {
      canvases = next.map(({ alias, path }) => ({ alias, path }));
      notify();
    },
  };
}
