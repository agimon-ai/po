import { z } from 'zod';

export const renderGridStyleSchema = z
  .object({
    id: z.number().int().nonnegative(),
    foreground: z.string().optional(),
    background: z.string().optional(),
    /** `default` means the terminal's own colour, which a reader leaves to its theme. */
    foreground_source: z.string().optional(),
    background_source: z.string().optional(),
    bold: z.boolean().optional(),
    faint: z.boolean().optional(),
    italic: z.boolean().optional(),
    underline: z.boolean().optional(),
    inverse: z.boolean().optional(),
    strikethrough: z.boolean().optional(),
  })
  .loose();

export const renderGridSpanSchema = z
  .object({
    row: z.number().int().nonnegative(),
    column: z.number().int().nonnegative(),
    text: z.string(),
    style_id: z.number().int().nonnegative().optional(),
    /** Display columns the span occupies, which wide glyphs make larger than its length. */
    cell_width: z.number().int().nonnegative().optional(),
  })
  .loose();

export const renderGridSchema = z
  .object({
    styles: z.array(renderGridStyleSchema).optional(),
    row_spans: z.array(renderGridSpanSchema).optional(),
    scrollback_spans: z.array(renderGridSpanSchema).optional(),
  })
  .loose();

export const terminalReplaySchema = z.object({ render_grid: renderGridSchema }).loose();

export type RenderGridStyle = z.infer<typeof renderGridStyleSchema>;
export type RenderGridSpan = z.infer<typeof renderGridSpanSchema>;
export type RenderGrid = z.infer<typeof renderGridSchema>;
