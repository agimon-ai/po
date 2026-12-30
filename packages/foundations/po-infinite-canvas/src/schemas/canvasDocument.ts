import { type Static, Type } from 'typebox';
import { Check, Errors } from 'typebox/value';

import { CANVAS_MAX_NOTE_LENGTH, CANVAS_MAX_REFERENCE_LENGTH } from '../constants/infiniteCanvas';
import { CanvasDocumentError } from '../dataTypes/CanvasDocumentError';
import { isCanvasReferencePath, isCanvasRelativePath } from '../types/canvasBoard';

/** A board file never exceeds 1 MiB on disk. */
export const CANVAS_MAX_BYTES = 1024 * 1024;
export const CANVAS_MAX_NODES = 500;
export const CANVAS_MAX_EDGES = 2000;
export const CANVAS_MAX_LABEL_LENGTH = 200;
/** Plugin `data` is bounded by its UTF-8 JSON size. */
export const CANVAS_MAX_DATA_BYTES = 16 * 1024;
export const CANVAS_MAX_COMMENTS = 200;
export const CANVAS_MAX_COMMENT_MESSAGES = 50;
export const CANVAS_MAX_COMMENT_LENGTH = 2000;

export const CANVAS_ID_PATTERN = '^[A-Za-z0-9_-]{1,64}$';
/** Built-in types match this too, so plugin types share one spelling rule. */
export const CANVAS_NODE_TYPE_PATTERN = '^[a-z][a-z0-9-]{0,31}$';
export const CANVAS_BUILTIN_NODE_TYPES = ['artifact', 'frame', 'story', 'note'] as const;
export const CANVAS_EDGE_KINDS = ['link', 'flow', 'sequence'] as const;
export const CANVAS_DEFAULT_EDGE_KIND = 'link';

export const CanvasEdgeKindSchema = Type.Union([Type.Literal('link'), Type.Literal('flow'), Type.Literal('sequence')]);
const Point = Type.Object({ x: Type.Number(), y: Type.Number() });
const PreviewDimension = Type.Integer({ minimum: 1, maximum: 8192 });
const Label = Type.String({ maxLength: CANVAS_MAX_LABEL_LENGTH });
const Id = Type.String({ pattern: CANVAS_ID_PATTERN });

/** Every field is optional here; per-type requirements are checked after the shape. Extra keys are preserved. */
export const CanvasNodeRefSchema = Type.Object({
  path: Type.Optional(Type.String({ maxLength: CANVAS_MAX_REFERENCE_LENGTH })),
  timeSeconds: Type.Optional(Type.Number({ minimum: 0 })),
  projectPath: Type.Optional(Type.String({ maxLength: CANVAS_MAX_REFERENCE_LENGTH })),
  storyPath: Type.Optional(Type.String({ maxLength: CANVAS_MAX_REFERENCE_LENGTH })),
  storyExport: Type.Optional(Type.String({ maxLength: CANVAS_MAX_LABEL_LENGTH })),
  previewViewport: Type.Optional(Type.Object({ width: PreviewDimension, height: PreviewDimension })),
  capture: Type.Optional(Type.String({ maxLength: CANVAS_MAX_REFERENCE_LENGTH })),
});

export const CanvasNodeSchema = Type.Object({
  id: Id,
  type: Type.String({ pattern: CANVAS_NODE_TYPE_PATTERN }),
  position: Point,
  size: Type.Optional(Type.Object({ width: Type.Number({ minimum: 0 }), height: Type.Number({ minimum: 0 }) })),
  label: Type.Optional(Label),
  ref: Type.Optional(CanvasNodeRefSchema),
  text: Type.Optional(Type.String({ maxLength: CANVAS_MAX_NOTE_LENGTH })),
  data: Type.Optional(Type.Unknown()),
});

const HandleSide = Type.Union([
  Type.Literal('top'),
  Type.Literal('right'),
  Type.Literal('bottom'),
  Type.Literal('left'),
]);

export const CanvasEdgeSchema = Type.Object({
  id: Id,
  source: Id,
  target: Id,
  label: Type.Optional(Label),
  kind: Type.Optional(CanvasEdgeKindSchema),
  /** The card sides the person drew the connector between; the view picks sides when these are left out. */
  sourceHandle: Type.Optional(HandleSide),
  targetHandle: Type.Optional(HandleSide),
});

/** A thread hangs on a card, a connector, or a board point; a point that lost its card names it in `detachedFrom`. */
export const CanvasCommentAnchorSchema = Type.Union([
  Type.Object({ kind: Type.Literal('node'), nodeId: Id }),
  Type.Object({ kind: Type.Literal('edge'), edgeId: Id }),
  Type.Object({ kind: Type.Literal('point'), x: Type.Number(), y: Type.Number(), detachedFrom: Type.Optional(Label) }),
]);

export const CanvasCommentMessageSchema = Type.Object({
  author: Type.Union([Type.Literal('person'), Type.Literal('po')]),
  body: Type.String({ minLength: 1, maxLength: CANVAS_MAX_COMMENT_LENGTH }),
  /** ISO 8601. */
  createdAt: Type.String({ maxLength: 40 }),
});

export const CanvasCommentSchema = Type.Object({
  id: Id,
  anchor: CanvasCommentAnchorSchema,
  /** `asked` waits on Po and `replied` waits on the person, who resolves it unless they asked Po to. */
  status: Type.Union([Type.Literal('open'), Type.Literal('asked'), Type.Literal('replied'), Type.Literal('resolved')]),
  messages: Type.Array(CanvasCommentMessageSchema, { minItems: 1, maxItems: CANVAS_MAX_COMMENT_MESSAGES }),
});

export const CanvasDocumentSchema = Type.Object({
  version: Type.Literal(1),
  title: Type.Optional(Label),
  viewport: Type.Optional(
    Type.Object({ x: Type.Number(), y: Type.Number(), zoom: Type.Number({ exclusiveMinimum: 0 }) }),
  ),
  nodes: Type.Array(CanvasNodeSchema, { maxItems: CANVAS_MAX_NODES }),
  edges: Type.Array(CanvasEdgeSchema, { maxItems: CANVAS_MAX_EDGES }),
  comments: Type.Optional(Type.Array(CanvasCommentSchema, { maxItems: CANVAS_MAX_COMMENTS })),
});

export type CanvasNodeRef = Static<typeof CanvasNodeRefSchema>;
export type CanvasNode = Static<typeof CanvasNodeSchema>;
export type CanvasEdge = Static<typeof CanvasEdgeSchema>;
export type CanvasComment = Static<typeof CanvasCommentSchema>;
export type CanvasEdgeKind = (typeof CANVAS_EDGE_KINDS)[number];
export type CanvasBuiltinNodeType = (typeof CANVAS_BUILTIN_NODE_TYPES)[number];
export type CanvasDocument = Static<typeof CanvasDocumentSchema>;

/** The edge's kind, `link` when the file leaves it out. */
export function canvasEdgeKind(edge: Pick<CanvasEdge, 'kind'>): CanvasEdgeKind {
  return edge.kind ?? CANVAS_DEFAULT_EDGE_KIND;
}

const utf8Length = (text: string): number => new TextEncoder().encode(text).byteLength;

function invalid(message: string): never {
  throw new CanvasDocumentError({ message: message, status: 400 });
}

function finite(value: { [key: string]: unknown } | undefined, where: string): void {
  if (value === undefined) return;
  for (const [key, entry] of Object.entries(value))
    if (typeof entry === 'number' && !Number.isFinite(entry)) invalid(`${where}.${key} must be a finite number.`);
}

function checkReference(value: string | undefined, where: string, check: (value: string) => boolean): void {
  if (value !== undefined && !check(value))
    invalid(`${where} must be a workspace-relative path, artifact:<path>, or @space:<id>/<path>.`);
}

function checkNode(node: CanvasNode, index: number): void {
  const where = `nodes[${index}]`;
  finite(node.position, `${where}.position`);
  finite(node.size, `${where}.size`);
  const ref = node.ref;
  checkReference(ref?.path, `${where}.ref.path`, isCanvasReferencePath);
  checkReference(ref?.capture, `${where}.ref.capture`, isCanvasReferencePath);
  checkReference(ref?.projectPath, `${where}.ref.projectPath`, isCanvasRelativePath);
  checkReference(ref?.storyPath, `${where}.ref.storyPath`, isCanvasRelativePath);
  if (ref?.timeSeconds !== undefined && !Number.isFinite(ref.timeSeconds))
    invalid(`${where}.ref.timeSeconds must be a finite number.`);
  if ((node.type === 'artifact' || node.type === 'frame') && !ref?.path) invalid(`${where} needs ref.path.`);
  if (node.type === 'story' && (!ref?.projectPath || !ref.storyPath))
    invalid(`${where} needs ref.projectPath and ref.storyPath.`);
  if (node.data !== undefined) {
    const json = JSON.stringify(node.data);
    if (json === undefined) invalid(`${where}.data must be JSON.`);
    if (utf8Length(json) > CANVAS_MAX_DATA_BYTES)
      throw new CanvasDocumentError({ message: `${where}.data exceeds ${CANVAS_MAX_DATA_BYTES} bytes.`, status: 413 });
  }
}

/**
 * Validate a board without changing it. Unknown node types and extra keys survive unchanged, so a board saved
 * by a newer plugin round-trips through this one.
 */
export function validateCanvasDocument(input: unknown): CanvasDocument {
  if (!Check(CanvasDocumentSchema, input)) {
    const [first] = Errors(CanvasDocumentSchema, input);
    invalid(`Invalid canvas document${first ? ` at ${first.instancePath || '/'}: ${first.message}` : ''}.`);
  }
  const document = input;
  finite(document.viewport, 'viewport');
  const ids = new Set<string>();
  document.nodes.forEach((node, index) => {
    if (ids.has(node.id)) invalid(`Duplicate node id ${node.id}.`);
    ids.add(node.id);
    checkNode(node, index);
  });
  const edgeIds = new Set<string>();
  for (const edge of document.edges) {
    if (edgeIds.has(edge.id)) invalid(`Duplicate edge id ${edge.id}.`);
    edgeIds.add(edge.id);
    if (!ids.has(edge.source) || !ids.has(edge.target)) invalid(`Edge ${edge.id} must connect existing nodes.`);
  }
  const commentIds = new Set<string>();
  for (const comment of document.comments ?? []) {
    if (commentIds.has(comment.id)) invalid(`Duplicate comment id ${comment.id}.`);
    commentIds.add(comment.id);
    const { anchor } = comment;
    if (anchor.kind === 'node' && !ids.has(anchor.nodeId))
      invalid(`Comment ${comment.id} must hang on an existing node.`);
    if (anchor.kind === 'edge' && !edgeIds.has(anchor.edgeId))
      invalid(`Comment ${comment.id} must hang on an existing edge.`);
    if (anchor.kind === 'point' && !(Number.isFinite(anchor.x) && Number.isFinite(anchor.y)))
      invalid(`Comment ${comment.id} anchor must be a finite point.`);
  }
  return document;
}

/** Validate and detach a document from the caller. */
export function parseCanvasDocument(input: unknown): CanvasDocument {
  return structuredClone(validateCanvasDocument(input));
}

/** Parse board file text, refusing anything over 1 MiB before decoding it as JSON. */
export function parseCanvasText(text: string): CanvasDocument {
  if (utf8Length(text) > CANVAS_MAX_BYTES)
    throw new CanvasDocumentError({ message: `Canvas exceeds the ${CANVAS_MAX_BYTES} byte limit.`, status: 413 });
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    invalid('Canvas file is not valid JSON.');
  }
  return parseCanvasDocument(value);
}

/** Validate and encode a board as stable, indented JSON within the 1 MiB file limit. */
export function serializeCanvasDocument(document: unknown): string {
  const text = `${JSON.stringify(parseCanvasDocument(document), null, 2)}\n`;
  if (utf8Length(text) > CANVAS_MAX_BYTES)
    throw new CanvasDocumentError({ message: `Canvas exceeds the ${CANVAS_MAX_BYTES} byte limit.`, status: 413 });
  return text;
}
