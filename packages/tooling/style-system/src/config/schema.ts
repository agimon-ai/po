/**
 * Zod schemas for `style-system.config.yaml` at both workspace root and project level.
 *
 * Every design system field is optional here. Required-ness is a property of the
 * MERGED result, not of any single file, and is enforced once by
 * `finalizeDesignSystemConfig`.
 */

import { z } from 'zod';
import { MAX_STYLE_SYSTEM_VIEWPORT_DIMENSION, SUPPORTED_COLOR_SCHEMES } from './types';

const viewportDimension = z.number().int().positive().max(MAX_STYLE_SYSTEM_VIEWPORT_DIMENSION);

const viewportSchema = z.object({ width: viewportDimension, height: viewportDimension }).strict();

const colorSchemeSchema = z.enum(SUPPORTED_COLOR_SCHEMES);

const designSystemTypeSchema = z.enum(['tailwind', 'shadcn']);

/** A single preset name, or an ordered list of them. */
const extendsSchema = z.union([z.string().min(1), z.array(z.string().min(1))]);

const nonempty = z.string().trim().min(1);
const designSystemFieldsSchema = z.object({
  role: z.enum(['host', 'library']).optional(),
  nativeStoryHost: nonempty.optional(),
  subsystem: z
    .object({
      id: nonempty.optional(),
      label: nonempty.optional(),
      principleDocuments: z.array(nonempty).optional(),
      review: z
        .object({
          rubric: z
            .array(z.object({ id: nonempty, rule: nonempty, severity: z.enum(['error', 'warn']).optional() }).strict())
            .optional(),
          rubricMode: z.enum(['extend', 'replace']).optional(),
          schemes: z.array(z.enum(['light', 'dark'])).optional(),
          viewports: z.array(viewportSchema).optional(),
        })
        .strict()
        .optional(),
    })
    .strict()
    .optional(),
  type: designSystemTypeSchema.optional(),
  bundler: z.string().min(1).optional(),
  brand: z.string().min(1).optional(),
  unistylesConfig: z.string().min(1).optional(),
  colorScheme: colorSchemeSchema.optional(),
  viewport: viewportSchema.optional(),
  tailwindConfig: z.string().min(1).optional(),
  themeProvider: z.string().min(1).optional(),
  rootComponent: z.string().min(1).optional(),
  cssFiles: z.array(z.string().min(1)).optional(),
  componentLibrary: z.string().min(1).optional(),
  themePath: z.string().min(1).optional(),
  sharedComponentTags: z.array(z.string().min(1)).optional(),
});

const customServiceSchema = z
  .object({
    customService: z.string().min(1).optional(),
  })
  .strict();

const presetSchema = designSystemFieldsSchema.extend({ extends: extendsSchema.optional() }).strict();

/**
 * Workspace root config.
 *
 * `root: true` is required rather than optional. It is an identity assertion: it
 * proves the file found at the presumed workspace root really is the root config,
 * which matters because workspace root detection falls back to `process.cwd()`.
 *
 * Note `bundler` here is the bundler SERVICE override ({ customService }), not the
 * per-project bundler id string. The object type plus `.strict()` turns the easy
 * mistake (`bundler: vite-react-native` at root level) into a parse error.
 */
export const styleSystemRootConfigSchema = z
  .object({
    root: z.literal(true),
    sharedComponentTags: z.array(z.string().min(1)).optional(),
    getCssClasses: customServiceSchema.optional(),
    bundler: customServiceSchema.optional(),
    defaults: designSystemFieldsSchema.strict().optional(),
    presets: z.record(z.string().min(1), presetSchema).optional(),
  })
  .strict();

/**
 * Project level config. `.strict()` rejects `root`, `defaults`, and `presets`, so a
 * project config can never be mistaken for the root config or vice versa.
 */
export const styleSystemProjectConfigSchema = designSystemFieldsSchema
  .extend({ extends: extendsSchema.optional() })
  .strict();

/**
 * Parse with a readable error. Config files are hand authored across the whole
 * workspace, so a raw ZodError dump is not an acceptable failure mode.
 */
export function parseOrThrow<T>(schema: z.ZodType<T>, value: unknown, sourceLabel: string): T {
  const result = schema.safeParse(value);
  if (result.success) {
    return result.data;
  }

  const issues = result.error.issues
    .map((issue) => `  - ${issue.path.length > 0 ? issue.path.join('.') : '(root)'}: ${issue.message}`)
    .join('\n');

  throw new Error(`Invalid style-system config in ${sourceLabel}:\n${issues}`);
}
