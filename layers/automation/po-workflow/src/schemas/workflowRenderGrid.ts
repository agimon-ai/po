import { Schema as S } from 'effect';

import { workflowStruct } from './workflowSchema';

export const renderGridStyleSchema = S.StructWithRest(
  workflowStruct({
    id: S.Finite.check(S.isInt()).check(S.isGreaterThanOrEqualTo(0)),
    foreground: S.optional(S.String),
    background: S.optional(S.String),
    /** `default` means the terminal's own colour, which a reader leaves to its theme. */
    foreground_source: S.optional(S.String),
    background_source: S.optional(S.String),
    bold: S.optional(S.Boolean),
    faint: S.optional(S.Boolean),
    italic: S.optional(S.Boolean),
    underline: S.optional(S.Boolean),
    inverse: S.optional(S.Boolean),
    strikethrough: S.optional(S.Boolean),
  }),
  [S.Record(S.String, S.Unknown)],
);

export const renderGridSpanSchema = S.StructWithRest(
  workflowStruct({
    row: S.Finite.check(S.isInt()).check(S.isGreaterThanOrEqualTo(0)),
    column: S.Finite.check(S.isInt()).check(S.isGreaterThanOrEqualTo(0)),
    text: S.String,
    style_id: S.optional(S.Finite.check(S.isInt()).check(S.isGreaterThanOrEqualTo(0))),
    /** Display columns the span occupies, which wide glyphs make larger than its length. */
    cell_width: S.optional(S.Finite.check(S.isInt()).check(S.isGreaterThanOrEqualTo(0))),
  }),
  [S.Record(S.String, S.Unknown)],
);

export const renderGridSchema = S.StructWithRest(
  workflowStruct({
    styles: S.optional(S.mutable(S.Array(renderGridStyleSchema))),
    row_spans: S.optional(S.mutable(S.Array(renderGridSpanSchema))),
    scrollback_spans: S.optional(S.mutable(S.Array(renderGridSpanSchema))),
  }),
  [S.Record(S.String, S.Unknown)],
);

export const terminalReplaySchema = S.StructWithRest(workflowStruct({ render_grid: renderGridSchema }), [
  S.Record(S.String, S.Unknown),
]);

export type RenderGridStyle = typeof renderGridStyleSchema.Type;
export type RenderGridSpan = typeof renderGridSpanSchema.Type;
export type RenderGrid = typeof renderGridSchema.Type;
