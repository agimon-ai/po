import { defineApiContract, jsonApiResponses } from '@agimon-ai/po-core/apiContracts';
import { Type } from 'typebox';

const Text = Type.String();
const Cell = Type.Object({ text: Text, input: Text, numeric: Type.Boolean(), bold: Type.Boolean() });
const View = Type.Object({
  sheets: Type.Array(Type.Object({ name: Text, protected: Type.Boolean() })),
  sheet: Type.Object({
    name: Text,
    protected: Type.Boolean(),
    widths: Type.Array(Type.Number()),
    heights: Type.Array(Type.Number()),
    rows: Type.Array(Type.Array(Type.Union([Cell, Type.Null()]))),
  }),
  revision: Type.Integer({ minimum: 0 }),
  file: Type.Object({
    state: Type.Union([Type.Literal('saved'), Type.Literal('consent'), Type.Literal('readOnly')]),
    lossyParts: Type.Array(Text),
  }),
});
const Line = { at: Type.Integer({ minimum: 1 }), count: Type.Optional(Type.Integer({ minimum: 1 })) };
const Edit = Type.Union([
  Type.Object({ kind: Type.Literal('setCell'), cell: Text, input: Text }),
  Type.Object({
    kind: Type.Union(['insertRows', 'deleteRows', 'insertColumns', 'deleteColumns'].map((kind) => Type.Literal(kind))),
    ...Line,
  }),
  Type.Object({
    kind: Type.Union([Type.Literal('columnWidth'), Type.Literal('rowHeight')]),
    ...Line,
    size: Type.Number({ minimum: 0 }),
  }),
  Type.Object({ kind: Type.Literal('addSheet'), name: Text }),
  Type.Object({ kind: Type.Literal('undo') }),
]);
/** A workspace-relative path, or `artifact:<relative>` for the session's artifacts. */
const Path = { name: 'path', in: 'query' as const, required: true, schema: Text };
const json = (schema: object) => ({ required: true, contentType: 'application/json', schema });
const route = {
  scope: 'session' as const,
  basePath: 'spreadsheet',
  authentication: 'owner' as const,
};

export const apiContracts = defineApiContract({
  version: 1,
  http: [
    {
      ...route,
      id: 'spreadsheet.view',
      path: '/workbook',
      method: 'GET',
      description: 'Open an .xlsx workbook and read one sheet; the first sheet when `sheet` is empty.',
      parameters: [Path, { name: 'sheet', in: 'query', required: false, schema: Text }],
      responses: jsonApiResponses(View),
    },
    {
      ...route,
      id: 'spreadsheet.edit',
      path: '/workbook/edit',
      method: 'POST',
      description:
        'Apply up to 500 edits in order and save them, fenced by the file SHA-256 and the optional revision. Protected sheets refuse every edit.',
      body: json(
        Type.Object({
          path: Text,
          sheet: Text,
          revision: Type.Optional(Type.Integer({ minimum: 0 })),
          edits: Type.Array(Edit, { minItems: 1, maxItems: 500 }),
        }),
      ),
      responses: jsonApiResponses(View),
    },
    {
      ...route,
      id: 'spreadsheet.consent',
      path: '/workbook/consent',
      method: 'POST',
      description: 'Record that the person agreed to save a workbook the engine may simplify, then save it.',
      body: json(Type.Object({ path: Text, sheet: Text })),
      responses: jsonApiResponses(View),
    },
    {
      ...route,
      id: 'spreadsheet.download',
      path: '/workbook/download',
      method: 'GET',
      description: 'Export the open workbook, edits included, as base64 XLSX bytes.',
      parameters: [Path],
      responses: jsonApiResponses(Type.Object({ name: Text, xlsx: Text })),
    },
  ],
  sockets: [],
  dynamic: [],
});
