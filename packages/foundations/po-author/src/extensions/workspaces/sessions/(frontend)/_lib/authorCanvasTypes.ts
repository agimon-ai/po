import type { SlotDataFill } from '@agimon-ai/po-core/web';
import { Store } from '@tanstack/store';

import type { AuthorCanvasTypeContribution } from '../../../../../types/authorCanvasType';
import { authorFrontendLogger as authorLogger } from './authorLogger';

/**
 * The `author.canvas-type` fills each session last published. Fills are only
 * readable through component props, and a canvas opened from a tab callback has
 * none, so the panel and the open-file tool card publish them here for that path.
 */
const canvasTypes = new Store<Readonly<Record<string, readonly AuthorCanvasTypeContribution[]>>>({});
const warnedTypes = new Store<Readonly<Record<string, true>>>({});

export function publishAuthorCanvasTypes(
  sessionId: string,
  fills: readonly SlotDataFill<AuthorCanvasTypeContribution>[],
): void {
  const next = fills.map((fill) => fill.data);
  const current = canvasTypes.state[sessionId] ?? [];
  if (current.length === next.length && current.every((entry, index) => entry === next[index])) return;
  canvasTypes.setState((state) => ({ ...state, [sessionId]: next }));
}

export function authorCanvasTypesFor(sessionId: string): readonly AuthorCanvasTypeContribution[] {
  return canvasTypes.state[sessionId] ?? [];
}

/** Calls `listener` when the fills published for this session change. */
export function subscribeAuthorCanvasTypes(sessionId: string, listener: () => void): () => void {
  let current = canvasTypes.state[sessionId];
  const subscription = canvasTypes.subscribe(() => {
    if (canvasTypes.state[sessionId] === current) return;
    current = canvasTypes.state[sessionId];
    listener();
  });
  return () => subscription.unsubscribe();
}

/** Calls `listener` when any session's published fills change, for a reader without a session to scope to. */
export function subscribeAllAuthorCanvasTypes(listener: () => void): () => void {
  const subscription = canvasTypes.subscribe(listener);
  return () => subscription.unsubscribe();
}

/** The first fill, in slot order, whose match accepts the path. A throwing match is no match, logged once per type. */
export function authorCanvasTypeForPath(
  types: readonly AuthorCanvasTypeContribution[],
  path: string,
): AuthorCanvasTypeContribution | undefined {
  return types.find((entry) => {
    try {
      return entry.match(path) === true;
    } catch (error) {
      if (warnedTypes.state[entry.type] !== true) {
        warnedTypes.setState((state) => ({ ...state, [entry.type]: true }));
        authorLogger.warn(`Author canvas type '${entry.type}' failed to match a path: ${String(error)}`);
      }
      return false;
    }
  });
}
