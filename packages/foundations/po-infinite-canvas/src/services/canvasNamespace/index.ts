import type { PoCodemodeNamespace } from '@agimon-ai/po-core/codemode';
import { Reconciler, fingerprint } from '@agimon-ai/po-reconcile';
import { Result, Schema, SchemaIssue } from 'effect';

import { CANVAS_NAMESPACE_NAME } from '../../constants/infiniteCanvas';
import { CanvasFileError } from '../../dataTypes/CanvasFileError';
import type { CanvasDocument } from '../../schemas/canvasDocument';
import { CANVAS_NAMESPACE_INPUTS as INPUTS, type CanvasNamespaceInputs as Inputs } from '../../schemas/canvasNamespace';
import type { PoInfiniteCanvasService } from '../canvasService/type';
import { addNodes, connect, disconnect, outlineCanvas, removeNodes, replyToComment, updateNode } from './graph';
import type { CanvasNamespaceOptions, CanvasNodePatch } from './type';

const SUMMARY =
  'Create, read and edit *.canvas.json boards (workspace, artifact:<path>, or temporary:<path>) that connect artifacts, stories, frames and notes with labeled link, flow and sequence edges; outline, add, update, remove, connect and preview nodes, reply to comment threads, and export a board, nodes or an area to PNG.';

const DECLARATIONS = `interface CanvasRef { path?: string; timeSeconds?: number; projectPath?: string; storyPath?: string; storyExport?: string; /** Logical HTML viewport in CSS pixels, integers 1..8192. Defaults to 1280 x 720. */ previewViewport?: { width: number; height: number }; /** Saved HTML or story preview image, such as the artifact: path in design.componentVisual artifacts[].path. */ capture?: string }
interface CanvasNode { id: string; type: string; position: { x: number; y: number }; size?: { width: number; height: number }; label?: string; ref?: CanvasRef; text?: string; data?: unknown }
interface CanvasEdge { id: string; source: string; target: string; label?: string; kind?: 'link' | 'flow' | 'sequence'; sourceHandle?: 'top' | 'right' | 'bottom' | 'left'; targetHandle?: 'top' | 'right' | 'bottom' | 'left' }
interface CanvasComment { id: string; anchor: { kind: 'node'; nodeId: string } | { kind: 'edge'; edgeId: string } | { kind: 'point'; x: number; y: number; detachedFrom?: string }; status: 'open' | 'asked' | 'replied' | 'resolved'; messages: { author: 'person' | 'po'; body: string; createdAt: string }[] }
interface CanvasDocument { version: 1; title?: string; viewport?: { x: number; y: number; zoom: number }; nodes: CanvasNode[]; edges: CanvasEdge[]; comments?: CanvasComment[] }
interface CanvasRead { path: string; kind: 'workspace' | 'artifact' | 'temporary'; document: CanvasDocument; sha256: string; writable: boolean }
interface CanvasSaved { path: string; sha256: string }
interface CanvasOutline { path: string; sha256: string; nodes: { id: string; type: string; label?: string; ref?: CanvasRef }[]; edges: { id: string; source: string; target: string; label?: string; kind: 'link' | 'flow' | 'sequence' }[]; sequences: string[][]; comments: CanvasComment[] }
type CanvasPreview = { kind: 'image' | 'video' | 'pdf'; src: { scope: 'workspace' | 'artifacts' | 'temporary'; path: string }; mimeType: string; timeSeconds?: number } | { kind: 'text'; text: string; truncated: boolean } | { kind: 'table'; rows: string[][]; truncated: boolean } | { kind: 'slides'; titles: string[]; truncated: boolean } | { kind: 'html'; html: string; truncated: boolean } | { kind: 'custom'; type: string; data: unknown } | { kind: 'unavailable'; reason: string };
type CanvasNodeInput = Omit<CanvasNode, 'id' | 'position'> & { id?: string; position?: { x: number; y: number } };
/** Paths end in .canvas.json: workspace-relative, 'artifact:<path>', or 'temporary:<path>'. Independent edits may rebase once on a conflict unless expectedSha256 is given, which fails with 409 instead. */
declare const canvas: {
  /** New board; 409 when the file exists. Pass a whole document, or just a title for an empty board. */
  create(input: { path: string; title?: string; document?: CanvasDocument }): Promise<CanvasSaved>;
  read(input: { path: string }): Promise<CanvasRead>;
  /** Nodes and edges without layout, plus ordered chains of sequence edges. Read this before editing. */
  outline(input: { path: string }): Promise<CanvasOutline>;
  /** Missing ids are generated and missing positions go on a grid right of the board. Answers the ids in order. */
  addNodes(input: { path: string; nodes: CanvasNodeInput[]; expectedSha256?: string }): Promise<CanvasSaved & { ids: string[] }>;
  /** Replaces the given fields; null removes label, ref, text, data or size. */
  updateNode(input: { path: string; id: string; patch: { label?: string | null; text?: string | null; data?: unknown; size?: {width:number; height:number} | null; ref?: CanvasRef | null; type?: string; position?: { x: number; y: number } }; expectedSha256?: string }): Promise<CanvasSaved>;
  /** Also removes every edge touching them; comment threads on them move to a board point. */
  removeNodes(input: { path: string; ids: string[]; expectedSha256?: string }): Promise<CanvasSaved & { removedEdges: string[] }>;
  /** kind defaults to 'link'. */
  connect(input: { path: string; source: string; target: string; label?: string; kind?: 'link' | 'flow' | 'sequence'; id?: string; expectedSha256?: string }): Promise<CanvasSaved & { id: string }>;
  /** By edge ids, or every edge from source to target. */
  disconnect(input: { path: string; ids?: string[]; source?: string; target?: string; expectedSha256?: string }): Promise<CanvasSaved & { removed: string[] }>;
  /** Up to 50 nodes; a node that cannot be shown answers kind 'unavailable'. */
  preview(input: { path: string; nodeIds: string[] }): Promise<Record<string, CanvasPreview>>;
  /** Answer a comment thread the person asked about (outline lists open threads). It waits on them again; resolve: true only when they asked you to close it. */
  reply(input: { path: string; threadId: string; body: string; resolve?: boolean; expectedSha256?: string }): Promise<CanvasSaved>;
  /** Render to PNG without opening the board: the whole board, nodeIds, or a board-coordinate area (not both). padding 40, scale 0.25..2 (lowered to fit 8192 px / 32 MP). Saves at outputPath ('artifact:<path>.png' or 'temporary:<path>.png', 409 unless overwrite). Pass the result to image() to look at it; images is omitted over 4 MiB. 503 without Po Desktop or the dev layer. */
  exportImage(input: { path: string; padding?: number; scale?: number; theme?: string; outputPath?: string; overwrite?: boolean } & ({ area: { x: number; y: number; width: number; height: number }; nodeIds?: never } | { area?: never; nodeIds?: string[] })): Promise<{ width: number; height: number; scale: number; bounds: { x: number; y: number; width: number; height: number }; nodes: number; savedPath?: string; warnings?: string[]; images?: { data: string; mimeType: 'image/png' }[] }>;
};`;

/** image() takes at most 5 MB; larger exports are saved and read back from disk instead. */
const MAX_INLINE_PNG_BASE64 = Math.ceil((4 * 1024 * 1024 * 4) / 3);

type Dependencies = (board: CanvasDocument) => unknown;

/** Besides explicit properties, resizing can move neighbouring cards. Protect all layout inputs in that case. */
function nodeDependencies(id: string, patch: CanvasNodePatch): Dependencies {
  return (board) => {
    const node = board.nodes.find((item) => item.id === id);
    if (!node) return null;
    const fields = Object.keys(patch)
      .sort()
      .map((key) => [key, node[key as keyof typeof node]]);
    const layout =
      'size' in patch || 'type' in patch
        ? board.nodes.map(({ id, type, size, position }) => [id, type, size, position])
        : undefined;
    return [node.type, node.ref, fields, layout];
  };
}

/** A save still needs the current file SHA. Only rebase an implicit edit over independent changes. */
export async function mutateCanvas<T>(
  service: PoInfiniteCanvasService,
  path: string,
  expectedSha256: string | undefined,
  signal: AbortSignal | undefined,
  apply: (document: CanvasDocument) => T,
  dependencies?: Dependencies,
): Promise<{ path: string; sha256: string; result: T }> {
  const stale = () =>
    new CanvasFileError({
      message: 'The canvas changed since expectedSha256. Read it again and reapply the edit.',
      status: 409,
    });
  let canRebase: ((latest: CanvasDocument) => boolean) | undefined;
  for (let attempt = 0; ; attempt += 1) {
    const current = await service.read(path, signal);
    if (expectedSha256 !== undefined && current.sha256 !== expectedSha256) throw stale();
    if (canRebase && !canRebase(current.document))
      throw new CanvasFileError({
        status: 409,
        message: 'A resource this edit depends on changed. Read the board before editing again.',
      });
    const document = structuredClone(current.document);
    const result = apply(document);
    try {
      const saved = await service.write(path, document, current.sha256, signal);
      return { path: saved.path, sha256: saved.sha256, result };
    } catch (error) {
      if (!(error instanceof CanvasFileError) || error.status !== 409) throw error;
      if (expectedSha256 !== undefined) throw stale();
      if (attempt > 0 || !dependencies) throw error;
      // Compute only on a failed compare-and-swap, never for an uncontended edit.
      const engine = new Reconciler();
      const observe = (board: CanvasDocument) => engine.observe(new Map([[path, fingerprint(dependencies(board))]]));
      const base = observe(current.document);
      canRebase = (latest) => {
        observe(latest);
        return (
          engine.check({ id: current.sha256, actor: 'canvas', intent: 0, base, reads: [], writes: [path] }, 0) ===
          'ready'
        );
      };
    }
  }
}

/**
 * `canvas` in code mode, over the session's `po/infinite-canvas`: the same files, validation and SHA fence as the
 * HTTP API. Bound per run: it refuses another session, honours the run's signal and disposal, validates input at the
 * boundary, and returns detached JSON.
 */
const CANVAS_WRITE = { effect: 'write', outputs: [{ key: 'path', format: 'temporary-canvas' }] } as const;

/** Child-visible canvas access: reads are free, edits write only the named board, reply acts for the main agent. */
export const CANVAS_ACCESS: NonNullable<PoCodemodeNamespace['access']> = {
  caller: 'any',
  childScope: 'honors-run-child',
  effect: 'read',
  members: {
    create: CANVAS_WRITE,
    addNodes: CANVAS_WRITE,
    updateNode: CANVAS_WRITE,
    removeNodes: CANVAS_WRITE,
    connect: CANVAS_WRITE,
    disconnect: CANVAS_WRITE,
    exportImage: { effect: 'write', outputs: [{ key: 'outputPath', optional: true, format: 'temporary-canvas-png' }] },
    reply: { caller: 'main', ...CANVAS_WRITE },
  },
};

export function createCanvasNamespace(options: CanvasNamespaceOptions): PoCodemodeNamespace {
  const { service } = options;
  return {
    name: CANVAS_NAMESPACE_NAME,
    guide: 'codemode-how-to-infinite-canvas',
    summary: SUMMARY,
    portable: true,
    access: CANVAS_ACCESS,
    declarations: DECLARATIONS,
    bind(run) {
      if (run.sessionId !== options.sessionId) throw new Error('canvas belongs to another session.');
      let disposed = false;
      run.onDispose(() => {
        disposed = true;
      });
      const { signal } = run;
      const edit = <T>(
        path: string,
        expected: string | undefined,
        apply: (document: CanvasDocument) => T,
        dependencies?: Dependencies,
      ) => mutateCanvas(service, path, expected, signal, apply, dependencies);

      const handlers: { [K in keyof Inputs]: (input: Inputs[K]) => Promise<unknown> } = {
        create: ({ path, title, document }) =>
          service.create(
            path,
            document ?? { version: 1, ...(title === undefined ? {} : { title }), nodes: [], edges: [] },
            signal,
          ),
        read: (input) => service.read(input.path, signal),
        async outline({ path }) {
          const { document, sha256, path: canonical } = await service.read(path, signal);
          return { path: canonical, sha256, ...outlineCanvas(document) };
        },
        async addNodes({ path, nodes, expectedSha256 }) {
          const { result, ...saved } = await edit(
            path,
            expectedSha256,
            (document) => addNodes(document, nodes),
            (board) => board.nodes.filter((node) => nodes.some((input) => input.id === node.id)),
          );
          return { ...saved, ids: result };
        },
        async updateNode({ path, id, patch, expectedSha256 }) {
          const { result: _result, ...saved } = await edit(
            path,
            expectedSha256,
            (document) => updateNode(document, id, patch),
            nodeDependencies(id, patch),
          );
          return saved;
        },
        async removeNodes({ path, ids, expectedSha256 }) {
          const { result, ...saved } = await edit(
            path,
            expectedSha256,
            (document) => removeNodes(document, ids),
            (board) => [
              board.nodes.filter((node) => ids.includes(node.id)),
              board.edges.filter((edge) => ids.includes(edge.source) || ids.includes(edge.target)),
              board.comments,
            ],
          );
          return { ...saved, removedEdges: result };
        },
        async connect({ path, expectedSha256, ...edge }) {
          const { result, ...saved } = await edit(
            path,
            expectedSha256,
            (document) => connect(document, edge),
            (board) =>
              board.nodes
                .filter((node) => node.id === edge.source || node.id === edge.target)
                .map((node) => [node.id, node.type, node.ref]),
          );
          return { ...saved, id: result };
        },
        async disconnect({ path, expectedSha256, ...selector }) {
          const { result, ...saved } = await edit(
            path,
            expectedSha256,
            (document) => disconnect(document, selector),
            (board) => [
              board.edges.filter((edge) =>
                selector.ids
                  ? selector.ids.includes(edge.id)
                  : edge.source === selector.source && edge.target === selector.target,
              ),
              board.comments,
            ],
          );
          return { ...saved, removed: result };
        },
        preview: ({ path, nodeIds }) => service.previews(path, nodeIds, signal),
        async reply({ path, threadId, body, resolve, expectedSha256 }) {
          const { result: _result, ...saved } = await edit(
            path,
            expectedSha256,
            (document) => replyToComment(document, threadId, body, resolve),
            (board) => board.comments?.find((thread) => thread.id === threadId),
          );
          return saved;
        },
        async exportImage(input) {
          const { png, warnings, ...image } = await service.exportImage(input, signal);
          return {
            ...image,
            ...(warnings.length ? { warnings } : {}),
            ...(png.length <= MAX_INLINE_PNG_BASE64 ? { images: [{ data: png, mimeType: 'image/png' }] } : {}),
          };
        },
      };

      const members: Record<string, unknown> = Object.create(null);
      for (const name of Object.keys(handlers) as (keyof Inputs)[])
        members[name] = async (input: unknown) => {
          signal.throwIfAborted();
          if (disposed) throw new Error('canvas run is disposed.');
          options.assertAvailable();
          const checked = Schema.decodeUnknownResult(INPUTS[name])(input);
          if (Result.isFailure(checked)) {
            const [first] = SchemaIssue.makeFormatterStandardSchemaV1()(checked.failure.issue).issues;
            throw new TypeError(
              `canvas.${name} got input it does not accept at /${first?.path?.map((part) => String(typeof part === 'object' ? part.key : part)).join('/') ?? ''}: ${first?.message ?? 'Invalid input'}.`,
            );
          }
          const result = await (handlers[name] as (value: unknown) => Promise<unknown>)(structuredClone(input));
          signal.throwIfAborted();
          options.assertAvailable();
          return structuredClone(result);
        };
      return members;
    },
  };
}
