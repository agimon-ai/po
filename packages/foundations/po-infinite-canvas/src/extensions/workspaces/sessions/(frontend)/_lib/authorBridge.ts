import {
  createApiClient,
  sessionApiAddress,
  type ApiResponseOf,
  type ApiRoutes,
  type SlotDeclaration,
  type TransientTab,
  type WebPluginSlotProps,
} from '@agimon-ai/po-core/web';
import { browserTransport } from '@agimon-ai/po-web-security/browser';

import { api } from '../../../../../../generated/client';
import { CANVAS_ARTIFACT_PREFIX, CANVAS_TEMPORARY_PREFIX } from '../../../../../constants/infiniteCanvas';

/**
 * What the board borrows from neighbouring packages without importing them:
 * Author's open action, and the routes that serve preview media bytes.
 *
 * DESIGN PATTERNS:
 * - Duck-typed slot declarations, as po-artifact's authorSourceAction does: a
 *   web plugin cannot import another feature package.
 * - Media bytes come from the host session file route (workspace files) or
 *   po-artifact's guarded content route (artifact files); this package serves
 *   none of its own.
 */

/** Author's `author.open-source` slot, declared by duck type. */
interface AuthorSourceAction {
  version: 1;
  createTab(input: { sessionId: string; path: string }): TransientTab;
  createCanvasTab?(
    input: { sessionId: string; path: string },
    slotData: WebPluginSlotProps['slotData'],
  ): TransientTab | undefined;
}

export const authorSourceActionSlot: SlotDeclaration<AuthorSourceAction> = {
  slot: 'author.open-source',
  parse(input) {
    if (typeof input !== 'object' || input === null) return null;
    const action = input as Partial<AuthorSourceAction>;
    return action.version === 1 && typeof action.createTab === 'function' ? (action as AuthorSourceAction) : null;
  },
};

/** Opens `path` in a full Author tab, Canvas tab, or scoped read-only preview for `temporary:` files. */
export function openInAuthor(props: WebPluginSlotProps, path: string): boolean {
  if (props.sessionId === null) return false;
  const action = props.slotData?.(authorSourceActionSlot)?.[0]?.data;
  if (path.startsWith(CANVAS_TEMPORARY_PREFIX)) {
    const canvasTab = action?.createCanvasTab?.({ sessionId: props.sessionId, path }, props.slotData);
    if (canvasTab !== undefined) {
      props.openTransientTab(canvasTab);
      return true;
    }
    const previewTab = props.fileTabFor(path);
    if (previewTab !== undefined) {
      props.openTransientTab(previewTab);
      return true;
    }
    return false;
  }
  if (typeof action?.createTab !== 'function') return false;
  const tab =
    action.createCanvasTab?.({ sessionId: props.sessionId, path }, props.slotData) ??
    action.createTab({ sessionId: props.sessionId, path });
  props.openTransientTab(tab);
  return true;
}

/**
 * po-artifact's read routes, restated because browser code cannot import that
 * package; it owns the artifact folder's guards.
 */
const artifactApi = createApiClient(
  {
    content: { method: 'GET', path: '/content', query: ['scope', 'path'], raw: true },
    list: {
      method: 'GET',
      path: '/',
      query: ['scope'],
      response: undefined as unknown as ApiResponseOf<{ items: { path: string; modifiedAt: number }[] }>,
    },
  } as const satisfies ApiRoutes,
  {
    scopes: ['session'] as const,
    basePath: 'artifacts',
    transport: (input, init) => browserTransport.fetch(input, init),
    sessionAddress: sessionApiAddress,
  },
);

/** The session's own artifacts as card references (`artifact:<path>`), newest first. */
export async function listArtifactPaths(
  sessionId: string,
  signal?: AbortSignal,
): Promise<{ path: string; modifiedAt: number }[]> {
  const result = await artifactApi.session(sessionId).list({ query: { scope: 'artifacts' }, signal });
  if (!result.ok) throw new Error(result.error || `Could not list artifacts (${result.status}).`);
  return result.data.items
    .map((item) => ({ path: `${CANVAS_ARTIFACT_PREFIX}${item.path}`, modifiedAt: item.modifiedAt }))
    .sort((left, right) => right.modifiedAt - left.modifiedAt);
}

/** The session's temporary files as card references (`temporary:<path>`), newest first. */
export async function listTemporaryPaths(
  sessionId: string,
  signal?: AbortSignal,
): Promise<{ path: string; modifiedAt: number }[]> {
  const result = await artifactApi.session(sessionId).list({ query: { scope: 'temporary' }, signal });
  if (!result.ok) return [];
  return result.data.items
    .map((item) => ({ path: `${CANVAS_TEMPORARY_PREFIX}${item.path}`, modifiedAt: item.modifiedAt }))
    .sort((left, right) => right.modifiedAt - left.modifiedAt);
}

export interface CanvasMediaSource {
  scope: 'workspace' | 'artifacts' | 'temporary';
  path: string;
}

/** An object URL for one preview's media bytes. Call `dispose` once the card no longer shows it. */
export async function loadCanvasMedia(
  sessionId: string,
  source: CanvasMediaSource,
  signal: AbortSignal,
): Promise<{ url: string; dispose(): void }> {
  const result =
    source.scope === 'artifacts' || source.scope === 'temporary'
      ? await artifactApi.session(sessionId).content({ query: { scope: source.scope, path: source.path }, signal })
      : await api.session(sessionId).file({ query: { path: source.path }, signal });
  if (!result.ok || result.response === undefined)
    throw new Error(`Preview media could not be loaded (${result.status}).`);
  const blob = await result.response.blob();
  signal.throwIfAborted();
  const url = URL.createObjectURL(blob);
  let disposed = false;
  return {
    url,
    dispose() {
      if (disposed) return;
      disposed = true;
      URL.revokeObjectURL(url);
    },
  };
}
