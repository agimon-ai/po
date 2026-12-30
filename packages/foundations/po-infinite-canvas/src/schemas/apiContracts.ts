import { defineApiContract, jsonApiResponses } from '@agimon-ai/po-core/apiContracts';
import { Type } from 'typebox';

import { CanvasDocumentSchema } from './canvasDocument';

const Text = Type.String();
const Sha = Type.String({ pattern: '^[a-f0-9]{64}$' });
/** A workspace-relative `*.canvas.json` path, `artifact:<relative>`, or `temporary:<relative>`. */
const Path = Type.String({ minLength: 1, maxLength: 1024 });
const Saved = Type.Object({ path: Text, sha256: Sha });
const Preview = Type.Union([
  Type.Object({
    kind: Type.Union([Type.Literal('image'), Type.Literal('video'), Type.Literal('pdf')]),
    src: Type.Object({ scope: Type.Union([Type.Literal('workspace'), Type.Literal('artifacts')]), path: Text }),
    mimeType: Text,
    timeSeconds: Type.Optional(Type.Number()),
  }),
  Type.Object({ kind: Type.Literal('text'), text: Text, language: Type.Optional(Text), truncated: Type.Boolean() }),
  Type.Object({
    kind: Type.Literal('table'),
    sheet: Type.Optional(Text),
    rows: Type.Array(Type.Array(Text)),
    truncated: Type.Boolean(),
  }),
  Type.Object({ kind: Type.Literal('slides'), titles: Type.Array(Text), truncated: Type.Boolean() }),
  Type.Object({ kind: Type.Literal('html'), html: Text, truncated: Type.Boolean() }),
  Type.Object({ kind: Type.Literal('custom'), type: Text, data: Type.Unknown() }),
  Type.Object({ kind: Type.Literal('unavailable'), reason: Text }),
]);
const json = (schema: object) => ({ required: true, contentType: 'application/json', schema });
const route = { scope: 'session' as const, basePath: 'infinite-canvas', authentication: 'owner' as const };

export const apiContracts = defineApiContract({
  version: 1,
  dynamic: [],
  sockets: [],
  http: [
    {
      ...route,
      id: 'infinite-canvas.document',
      path: '/document',
      method: 'GET',
      description: 'Read and validate a *.canvas.json board.',
      parameters: [{ name: 'path', in: 'query', required: true, schema: Path }],
      responses: jsonApiResponses(
        Type.Object({
          path: Text,
          kind: Type.Union([Type.Literal('workspace'), Type.Literal('artifact'), Type.Literal('temporary')]),
          document: CanvasDocumentSchema,
          sha256: Sha,
          writable: Type.Boolean(),
        }),
      ),
    },
    {
      ...route,
      id: 'infinite-canvas.create',
      path: '/document/create',
      method: 'POST',
      description: 'Create a new board; 409 when the file exists.',
      body: json(Type.Object({ path: Path, document: CanvasDocumentSchema })),
      responses: jsonApiResponses(Saved),
    },
    {
      ...route,
      id: 'infinite-canvas.new',
      path: '/document/new',
      method: 'POST',
      description:
        'Create an empty board in the configured canvas.directory (default artifact:canvas) under a free name.',
      body: json(Type.Object({ title: Type.Optional(Type.String({ maxLength: 200 })) })),
      responses: jsonApiResponses(Saved),
    },
    {
      ...route,
      id: 'infinite-canvas.write',
      path: '/document',
      method: 'PUT',
      description: 'Replace a board while it still has expectedSha256; 409 when it changed elsewhere.',
      body: json(Type.Object({ path: Path, document: CanvasDocumentSchema, expectedSha256: Sha })),
      responses: jsonApiResponses(Saved),
    },
    {
      ...route,
      id: 'infinite-canvas.previews',
      path: '/previews',
      method: 'POST',
      description: 'Previews for up to 50 nodes; a node that cannot be shown answers unavailable.',
      body: json(Type.Object({ path: Path, nodeIds: Type.Array(Text, { maxItems: 50 }) })),
      responses: jsonApiResponses(Type.Object({ previews: Type.Record(Text, Preview) })),
    },
  ],
});
