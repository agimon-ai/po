import { type Static, type TSchema, Type } from 'typebox';

const Path = Type.String({ minLength: 1, maxLength: 1024 });
const Sheet = Type.String({ maxLength: 31 });
const At = Type.Integer({ minimum: 1 });
const Count = Type.Optional(Type.Integer({ minimum: 1 }));
const Lines = Type.Object({ path: Path, sheet: Sheet, at: At, count: Count }, { additionalProperties: false });

/** Each `spreadsheet` member's input; the session API checks ranges and cell names. */
export const SPREADSHEET_NAMESPACE_INPUTS = {
  read: Type.Object({ path: Path, sheet: Type.Optional(Sheet) }, { additionalProperties: false }),
  setCells: Type.Object(
    {
      path: Path,
      sheet: Sheet,
      cells: Type.Array(
        Type.Object(
          { cell: Type.String({ maxLength: 10 }), input: Type.String({ maxLength: 32_767 }) },
          { additionalProperties: false },
        ),
        { minItems: 1, maxItems: 500 },
      ),
      revision: Type.Optional(Type.Integer({ minimum: 0 })),
    },
    { additionalProperties: false },
  ),
  insertRows: Lines,
  deleteRows: Lines,
  insertColumns: Lines,
  deleteColumns: Lines,
  addSheet: Type.Object({ path: Path, name: Sheet }, { additionalProperties: false }),
  setSize: Type.Object(
    {
      path: Path,
      sheet: Sheet,
      kind: Type.Union([Type.Literal('columnWidth'), Type.Literal('rowHeight')]),
      at: At,
      count: Count,
      size: Type.Number({ minimum: 0 }),
    },
    { additionalProperties: false },
  ),
  undo: Type.Object({ path: Path, sheet: Sheet }, { additionalProperties: false }),
} satisfies Record<string, TSchema>;

export type SpreadsheetNamespaceInputs = {
  [K in keyof typeof SPREADSHEET_NAMESPACE_INPUTS]: Static<(typeof SPREADSHEET_NAMESPACE_INPUTS)[K]>;
};
