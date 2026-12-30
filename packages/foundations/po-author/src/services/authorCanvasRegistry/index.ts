import type { ArtifactWorkflowVisibility } from '@agimon-ai/po-artifact';
import type { FileSystem } from '@agimon-ai/po-core/platform';

import { AuthorBridgeError } from '../../dataTypes/AuthorBridgeError';
import type { AuthorBridgeState } from '../../models/authorBridgeState';
import { AUTHOR_ALIAS_PATTERN } from '../../schemas/authorTools';
import type {
  AuthorCanvasView,
  AuthorOpenFileResult,
  AuthorViewportCatalogSnapshot,
  UseAuthorToolInput,
} from '../../types/author';
import { AUTHOR_MAX_CANVASES, type AuthorOpenCanvas } from '../../types/webAuthor';
import { inspectSource, resolveDocument, type AuthorSpaceResolutionContext } from '../structuredDocuments/document';

interface Canvas {
  alias: string;
  path: string;
  realPath: string;
  bridge: AuthorBridgeState;
  closed: boolean;
  readyOnce: boolean;
}

export function createAuthorCanvasRegistry(
  cwd: string | undefined,
  createBridge: () => AuthorBridgeState,
  /** Admits the session's artifact folder beside the working tree. */
  sessionId?: string,
  environment?: Readonly<Record<string, string | undefined>>,
  workflowVisible?: ArtifactWorkflowVisibility,
  fileSystem?: FileSystem,
  spaceContext?: () => Promise<AuthorSpaceResolutionContext | undefined> | AuthorSpaceResolutionContext | undefined,
) {
  // Insertion order is recency order: a successful open moves its canvas to the end.
  const byAlias = new Map<string, Canvas>();
  const byPath = new Map<string, Canvas>();
  // ponytail: grows by one alias per eviction for the session's lifetime; cap it if sessions churn thousands of files.
  const retired = new Map<string, string>();
  const listeners = new Set<() => void>();
  const changed = () => {
    for (const listener of listeners) listener();
  };

  const select = (alias?: string): Canvas => {
    if (alias !== undefined) {
      if (!AUTHOR_ALIAS_PATTERN.test(alias))
        throw new AuthorBridgeError({ message: 'Invalid Author canvas alias.', status: 400 });
      const canvas = byAlias.get(alias);
      const retiredPath = retired.get(alias);
      if (canvas === undefined && retiredPath !== undefined)
        throw new AuthorBridgeError({
          message: `Author canvas '${alias}' was closed to make room for newer canvases. Reopen ${retiredPath} with webmcp.open (or open_authoring_file).`,
          status: 404,
        });
      if (canvas === undefined)
        throw new AuthorBridgeError({
          message: `Unknown Author canvas '${alias}'. Call webmcp.describe() (or describe_author_tools({})) for available aliases.`,
          status: 404,
        });
      return canvas;
    }
    const canvases = [...byAlias.values()].filter((canvas) => !canvas.closed);
    if (canvases.length !== 1)
      throw new AuthorBridgeError({
        message: 'Specify a canvas alias. Call webmcp.describe() (or describe_author_tools({})) to list canvases.',
        status: 409,
      });
    return canvases[0]!;
  };

  const view = (canvas: Canvas): AuthorCanvasView => {
    if (canvas.closed) return { alias: canvas.alias, path: canvas.path, status: 'unavailable' };
    try {
      canvas.bridge.describe();
      canvas.readyOnce = true;
      return { alias: canvas.alias, path: canvas.path, status: 'ready' };
    } catch {
      return { alias: canvas.alias, path: canvas.path, status: canvas.readyOnce ? 'unavailable' : 'opening' };
    }
  };

  return {
    async open(requestedPath: string, signal?: AbortSignal, requestedAlias?: string): Promise<AuthorOpenFileResult> {
      signal?.throwIfAborted();
      if (requestedAlias !== undefined && !AUTHOR_ALIAS_PATTERN.test(requestedAlias))
        throw new AuthorBridgeError({ message: 'Invalid Author canvas alias.', status: 400 });
      const resolvedSpace = spaceContext ? await spaceContext() : undefined;
      const source = await resolveDocument(cwd, requestedPath, sessionId, environment, fileSystem, {
        ...resolvedSpace,
        ...(signal ? { signal } : {}),
      });
      const { byteLength, sourceSha256 } = await inspectSource(source, workflowVisible, fileSystem);
      signal?.throwIfAborted();
      const { realPath, path: canonicalPath } = source;
      const occupied = requestedAlias === undefined ? undefined : byAlias.get(requestedAlias);
      if (occupied !== undefined && occupied.realPath !== realPath)
        throw new AuthorBridgeError({
          message: `Author canvas alias '${requestedAlias}' already names ${occupied.path}.`,
          status: 409,
        });
      const existing = byPath.get(realPath);
      if (existing !== undefined) {
        if (existing.closed) existing.readyOnce = false;
        existing.closed = false;
        byAlias.delete(existing.alias);
        byAlias.set(existing.alias, existing);
        changed();
        return {
          path: existing.path,
          byteLength,
          ...(sourceSha256 === undefined ? {} : { sourceSha256 }),
          alias: existing.alias,
          status: view(existing).status,
          reused: true,
        };
      }
      if (byAlias.size >= AUTHOR_MAX_CANVASES) {
        const values = [...byAlias.values()];
        const reclaimed = values.find((canvas) => canvas.closed);
        const evicted = reclaimed ?? values[0]!;
        evicted.bridge.close();
        byAlias.delete(evicted.alias);
        byPath.delete(evicted.realPath);
        if (reclaimed === undefined) retired.set(evicted.alias, evicted.path);
      }
      const base =
        (source.kind === 'workspace' ? source.path : source.relative)
          .split('/')
          .at(-1)!
          .replace(/\.[^.]*$/u, '')
          .toLowerCase()
          .replace(/[^a-z0-9_-]+/gu, '-')
          .replace(/^[^a-z]+/u, 'canvas-')
          .slice(0, 48) || 'canvas';
      // An evicted file gets its old name back so the agent's alias keeps working.
      const revived = [...retired].find(([, retiredPath]) => retiredPath === canonicalPath)?.[0];
      if (revived !== undefined) retired.delete(revived);
      if (requestedAlias !== undefined) retired.delete(requestedAlias);
      let alias = requestedAlias ?? revived ?? base;
      for (let suffix = 2; byAlias.has(alias) || retired.has(alias); suffix++) alias = `${base.slice(0, 56)}-${suffix}`;
      const canvas: Canvas = {
        alias,
        path: canonicalPath,
        realPath,
        bridge: createBridge(),
        closed: false,
        readyOnce: false,
      };
      byAlias.set(alias, canvas);
      byPath.set(realPath, canvas);
      changed();
      return {
        path: canonicalPath,
        byteLength,
        ...(sourceSha256 === undefined ? {} : { sourceSha256 }),
        alias,
        status: 'opening',
        reused: false,
      };
    },
    describe(alias?: string): AuthorViewportCatalogSnapshot {
      const canvases = [...byAlias.values()].map(view);
      // Without an alias, describe the one live canvas; a disconnected one that is not yet closed must not make it ambiguous.
      const live = canvases.filter((canvas) => canvas.status !== 'unavailable');
      const target = alias !== undefined ? select(alias) : live.length === 1 ? byAlias.get(live[0]!.alias) : undefined;
      if (target === undefined) {
        return {
          catalogToken: '',
          tools: [],
          canvases,
          nextStep:
            'Open a file with webmcp.open (or open_authoring_file), then describe it with webmcp.describe({"alias":"canvas-name"}) (or describe_author_tools).',
        };
      }
      const status = view(target).status;
      const base = { alias: target.alias, path: target.path, status, canvases };
      if (status !== 'ready') {
        return {
          ...base,
          catalogToken: '',
          tools: [],
          nextStep:
            status === 'opening'
              ? `Wait for ${target.alias} to be ready, then call webmcp.describe({"alias":"${target.alias}"}) (or describe_author_tools).`
              : `Reopen ${target.path} with webmcp.open({"path":"${target.path}","alias":"${target.alias}"}) (or open_authoring_file).`,
        };
      }
      return { ...base, ...target.bridge.describe() };
    },
    invoke(input: UseAuthorToolInput, signal?: AbortSignal) {
      const target = select(input.alias);
      if (target.closed)
        throw new AuthorBridgeError({ message: `Canvas '${target.alias}' is closed. Reopen its file.`, status: 503 });
      return target.bridge.invoke(input, signal).then((result) => ({ ...result, alias: target.alias }));
    },
    bridge(alias: string): AuthorBridgeState {
      const canvas = select(alias);
      if (canvas.closed)
        throw new AuthorBridgeError({ message: `Canvas '${alias}' is closed. Reopen its file.`, status: 503 });
      return canvas.bridge;
    },
    close(alias: string): void {
      if (!byAlias.has(alias) && retired.has(alias)) return;
      const canvas = select(alias);
      canvas.closed = true;
      canvas.bridge.close();
      canvas.bridge = createBridge();
      changed();
    },
    /** Canvases still open, oldest first; a canvas whose browser disconnected still counts. `po/author` adds the type. */
    openCanvases(): Omit<AuthorOpenCanvas, 'type'>[] {
      return [...byAlias.values()]
        .filter((canvas) => !canvas.closed)
        .map((canvas) => ({ alias: canvas.alias, path: canvas.path }));
    },
    onChange(listener: () => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    dispose(): void {
      for (const canvas of byAlias.values()) canvas.bridge.close();
      byAlias.clear();
      byPath.clear();
    },
  };
}

export type AuthorCanvasRegistry = ReturnType<typeof createAuthorCanvasRegistry>;
