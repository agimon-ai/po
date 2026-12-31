import { Schema, type Types } from 'effect';

import { CANVAS_MAX_NOTE_LENGTH, CANVAS_MAX_REFERENCE_LENGTH } from '../constants/infiniteCanvas';
import {
  CANVAS_ID_PATTERN,
  CANVAS_NODE_TYPE_PATTERN,
  CANVAS_MAX_LABEL_LENGTH,
  CANVAS_MAX_COMMENT_LENGTH,
  CANVAS_EDGE_KINDS,
} from './canvasDocument';
const CanvasEdgeKindSchema = Schema.Literals(CANVAS_EDGE_KINDS);
const Point = Schema.Struct({ x: Schema.Finite, y: Schema.Finite });
const PreviewDimension = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 8192 }));
const Label = Schema.String.check(Schema.isMaxCodePoints(CANVAS_MAX_LABEL_LENGTH));
const Id = Schema.String.check(Schema.isPattern(new RegExp(CANVAS_ID_PATTERN, 'u')));

/** Every field is optional here; per-type requirements are checked after the shape. Extra keys are preserved. */
const CanvasNodeRefSchema = Schema.Struct({
  path: Schema.optional(Schema.String.check(Schema.isMaxCodePoints(CANVAS_MAX_REFERENCE_LENGTH))),
  timeSeconds: Schema.optional(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))),
  projectPath: Schema.optional(Schema.String.check(Schema.isMaxCodePoints(CANVAS_MAX_REFERENCE_LENGTH))),
  storyPath: Schema.optional(Schema.String.check(Schema.isMaxCodePoints(CANVAS_MAX_REFERENCE_LENGTH))),
  storyExport: Schema.optional(Schema.String.check(Schema.isMaxCodePoints(CANVAS_MAX_LABEL_LENGTH))),
  previewViewport: Schema.optional(Schema.Struct({ width: PreviewDimension, height: PreviewDimension })),
  capture: Schema.optional(Schema.String.check(Schema.isMaxCodePoints(CANVAS_MAX_REFERENCE_LENGTH))),
});

const NodeType = Schema.String.check(Schema.isPattern(new RegExp(CANVAS_NODE_TYPE_PATTERN, 'u')));
const Text = Schema.String.check(Schema.isMaxCodePoints(CANVAS_MAX_NOTE_LENGTH));
const Size = Schema.Struct({
  width: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
  height: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
});

// Only the patch and export options themselves are closed, not their nested objects.
function closed<const F extends Schema.Struct.Fields>(fields: F) {
  return Schema.StructWithRest(Schema.Struct(fields), [Schema.Record(Schema.String, Schema.Unknown)]).check(
    Schema.makeFilter(
      (value) => Object.keys(value).every((key) => Object.hasOwn(fields, key)) || 'Unexpected property',
    ),
  );
}
const Path = Schema.String.check(Schema.isBetweenCodePoints(1, 1024));
const Sha = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u));
const nullable = <T extends Schema.Constraint>(schema: T) => Schema.optional(Schema.NullOr(schema));
export const CanvasNodeInputSchema = Schema.Struct({
  id: Schema.optional(Id),
  type: NodeType,
  position: Schema.optional(Point),
  size: Schema.optional(Size),
  label: Schema.optional(Label),
  ref: Schema.optional(CanvasNodeRefSchema),
  text: Schema.optional(Text),
  data: Schema.optional(Schema.Unknown),
});

export const CanvasNodePatchSchema = closed({
  type: Schema.optional(NodeType),
  position: Schema.optional(Point),
  size: nullable(Size),
  label: nullable(Label),
  ref: nullable(CanvasNodeRefSchema),
  text: nullable(Text),
  data: nullable(Schema.Unknown),
});

const Write = { path: Path, expectedSha256: Schema.optional(Sha) };

/** The `canvas` namespace's inputs, checked before any work. The saved board is validated again on write. */
export const CANVAS_NAMESPACE_INPUTS = {
  create: Schema.Struct({
    path: Path,
    title: Schema.optional(Label),
    document: Schema.optional(Schema.Unknown),
  }),
  read: Schema.Struct({ path: Path }),
  outline: Schema.Struct({ path: Path }),
  addNodes: Schema.Struct({
    ...Write,
    nodes: Schema.Array(CanvasNodeInputSchema).check(Schema.isBetweenLength(1, 500)),
  }),
  updateNode: Schema.Struct({ ...Write, id: Id, patch: CanvasNodePatchSchema }),
  removeNodes: Schema.Struct({ ...Write, ids: Schema.Array(Id).check(Schema.isBetweenLength(1, 500)) }),
  connect: Schema.Struct({
    ...Write,
    id: Schema.optional(Id),
    source: Id,
    target: Id,
    label: Schema.optional(Label),
    kind: Schema.optional(CanvasEdgeKindSchema),
  }),
  disconnect: Schema.Struct({
    ...Write,
    ids: Schema.optional(Schema.Array(Id).check(Schema.isBetweenLength(1, 2000))),
    source: Schema.optional(Id),
    target: Schema.optional(Id),
  }),
  preview: Schema.Struct({ path: Path, nodeIds: Schema.Array(Id).check(Schema.isBetweenLength(1, 50)) }),
  reply: Schema.Struct({
    ...Write,
    threadId: Id,
    body: Schema.String.check(Schema.isBetweenCodePoints(1, CANVAS_MAX_COMMENT_LENGTH)),
    resolve: Schema.optional(Schema.Boolean),
  }),
  exportImage: closed({
    path: Path,
    area: Schema.optional(
      Schema.Struct({
        x: Schema.Finite,
        y: Schema.Finite,
        width: Schema.Finite.check(Schema.isGreaterThan(0)),
        height: Schema.Finite.check(Schema.isGreaterThan(0)),
      }),
    ),
    nodeIds: Schema.optional(Schema.Array(Id).check(Schema.isBetweenLength(1, 2000))),
    padding: Schema.optional(Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1000 }))),
    scale: Schema.optional(Schema.Finite.check(Schema.isBetween({ minimum: 0.25, maximum: 2 }))),
    theme: Schema.optional(Schema.String.check(Schema.isBetweenCodePoints(1, 100))),
    outputPath: Schema.optional(Path),
    overwrite: Schema.optional(Schema.Boolean),
  }),
};

export type CanvasNamespaceInputs = {
  [K in keyof typeof CANVAS_NAMESPACE_INPUTS]: Types.DeepMutable<(typeof CANVAS_NAMESPACE_INPUTS)[K]['Type']>;
};
