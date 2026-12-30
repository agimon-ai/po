import { type Static, Type } from 'typebox';

import {
  CANVAS_ID_PATTERN,
  CANVAS_MAX_COMMENT_LENGTH,
  CanvasEdgeKindSchema,
  CanvasNodeRefSchema,
  CanvasNodeSchema,
} from './canvasDocument';

const node = CanvasNodeSchema.properties;
const Path = Type.String({ minLength: 1, maxLength: 1024 });
const Id = Type.String({ pattern: CANVAS_ID_PATTERN });
const Sha = Type.String({ pattern: '^[a-f0-9]{64}$' });
const nullable = <T extends Parameters<typeof Type.Union>[0][number]>(schema: T) =>
  Type.Optional(Type.Union([schema, Type.Null()]));

export const CanvasNodeInputSchema = Type.Object({
  id: Type.Optional(Id),
  type: node.type,
  position: Type.Optional(node.position),
  size: node.size,
  label: node.label,
  ref: node.ref,
  text: node.text,
  data: node.data,
});

export const CanvasNodePatchSchema = Type.Object(
  {
    type: Type.Optional(node.type),
    position: Type.Optional(node.position),
    size: nullable(Type.Object({ width: Type.Number({ minimum: 0 }), height: Type.Number({ minimum: 0 }) })),
    label: nullable(Type.String({ maxLength: 200 })),
    ref: nullable(CanvasNodeRefSchema),
    text: nullable(Type.String({ maxLength: 4000 })),
    data: nullable(Type.Unknown()),
  },
  { additionalProperties: false },
);

const Write = { path: Path, expectedSha256: Type.Optional(Sha) };

/** The `canvas` namespace's inputs, checked before any work. The saved board is validated again on write. */
export const CANVAS_NAMESPACE_INPUTS = {
  create: Type.Object({
    path: Path,
    title: Type.Optional(Type.String({ maxLength: 200 })),
    document: Type.Optional(Type.Unknown()),
  }),
  read: Type.Object({ path: Path }),
  outline: Type.Object({ path: Path }),
  addNodes: Type.Object({ ...Write, nodes: Type.Array(CanvasNodeInputSchema, { minItems: 1, maxItems: 500 }) }),
  updateNode: Type.Object({ ...Write, id: Id, patch: CanvasNodePatchSchema }),
  removeNodes: Type.Object({ ...Write, ids: Type.Array(Id, { minItems: 1, maxItems: 500 }) }),
  connect: Type.Object({
    ...Write,
    id: Type.Optional(Id),
    source: Id,
    target: Id,
    label: Type.Optional(Type.String({ maxLength: 200 })),
    kind: Type.Optional(CanvasEdgeKindSchema),
  }),
  disconnect: Type.Object({
    ...Write,
    ids: Type.Optional(Type.Array(Id, { minItems: 1, maxItems: 2000 })),
    source: Type.Optional(Id),
    target: Type.Optional(Id),
  }),
  preview: Type.Object({ path: Path, nodeIds: Type.Array(Id, { minItems: 1, maxItems: 50 }) }),
  reply: Type.Object({
    ...Write,
    threadId: Id,
    body: Type.String({ minLength: 1, maxLength: CANVAS_MAX_COMMENT_LENGTH }),
    resolve: Type.Optional(Type.Boolean()),
  }),
  exportImage: Type.Object(
    {
      path: Path,
      area: Type.Optional(
        Type.Object({
          x: Type.Number(),
          y: Type.Number(),
          width: Type.Number({ exclusiveMinimum: 0 }),
          height: Type.Number({ exclusiveMinimum: 0 }),
        }),
      ),
      nodeIds: Type.Optional(Type.Array(Id, { minItems: 1, maxItems: 2000 })),
      padding: Type.Optional(Type.Number({ minimum: 0, maximum: 1000 })),
      scale: Type.Optional(Type.Number({ minimum: 0.25, maximum: 2 })),
      theme: Type.Optional(Type.String({ minLength: 1, maxLength: 100 })),
      outputPath: Type.Optional(Path),
      overwrite: Type.Optional(Type.Boolean()),
    },
    { additionalProperties: false },
  ),
};

export type CanvasNamespaceInputs = {
  [K in keyof typeof CANVAS_NAMESPACE_INPUTS]: Static<(typeof CANVAS_NAMESPACE_INPUTS)[K]>;
};
