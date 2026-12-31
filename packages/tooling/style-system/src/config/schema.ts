/**
 * Effect schemas for `style-system.config.yaml` at both workspace root and project level.
 *
 * Every design system field is optional here. Required-ness is a property of the
 * MERGED result, not of any single file, and is enforced once by
 * `finalizeDesignSystemConfig`.
 */

import { Schema, SchemaIssue } from 'effect';
import { MAX_STYLE_SYSTEM_VIEWPORT_DIMENSION, SUPPORTED_COLOR_SCHEMES } from './types';

const viewportDimension = Schema.Int.check(Schema.isGreaterThan(0)).check(
  Schema.isLessThanOrEqualTo(MAX_STYLE_SYSTEM_VIEWPORT_DIMENSION),
);

const viewportSchema = Schema.Struct({ width: viewportDimension, height: viewportDimension });

const colorSchemeSchema = Schema.Literals(SUPPORTED_COLOR_SCHEMES);

const designSystemTypeSchema = Schema.Literals(['tailwind', 'shadcn']);

/** A single preset name, or an ordered list of them. */
const extendsSchema = Schema.Union([
  Schema.String.check(Schema.isMinLength(1)),
  Schema.mutable(Schema.Array(Schema.String.check(Schema.isMinLength(1)))),
]);

const nonempty = Schema.Trim.check(Schema.isMinLength(1));
const designSystemFieldsSchema = Schema.Struct({
  role: Schema.optional(Schema.Literals(['host', 'library'])),
  nativeStoryHost: Schema.optional(nonempty),
  subsystem: Schema.optional(
    Schema.Struct({
      id: Schema.optional(nonempty),
      label: Schema.optional(nonempty),
      principleDocuments: Schema.optional(Schema.mutable(Schema.Array(nonempty))),
      review: Schema.optional(
        Schema.Struct({
          rubric: Schema.optional(
            Schema.mutable(
              Schema.Array(
                Schema.Struct({
                  id: nonempty,
                  rule: nonempty,
                  severity: Schema.optional(Schema.Literals(['error', 'warn'])),
                }),
              ),
            ),
          ),
          rubricMode: Schema.optional(Schema.Literals(['extend', 'replace'])),
          schemes: Schema.optional(Schema.mutable(Schema.Array(Schema.Literals(['light', 'dark'])))),
          viewports: Schema.optional(Schema.mutable(Schema.Array(viewportSchema))),
        }),
      ),
    }),
  ),
  type: Schema.optional(designSystemTypeSchema),
  bundler: Schema.optional(Schema.String.check(Schema.isMinLength(1))),
  brand: Schema.optional(Schema.String.check(Schema.isMinLength(1))),
  unistylesConfig: Schema.optional(Schema.String.check(Schema.isMinLength(1))),
  colorScheme: Schema.optional(colorSchemeSchema),
  viewport: Schema.optional(viewportSchema),
  tailwindConfig: Schema.optional(Schema.String.check(Schema.isMinLength(1))),
  themeProvider: Schema.optional(Schema.String.check(Schema.isMinLength(1))),
  rootComponent: Schema.optional(Schema.String.check(Schema.isMinLength(1))),
  cssFiles: Schema.optional(Schema.mutable(Schema.Array(Schema.String.check(Schema.isMinLength(1))))),
  componentLibrary: Schema.optional(Schema.String.check(Schema.isMinLength(1))),
  themePath: Schema.optional(Schema.String.check(Schema.isMinLength(1))),
  sharedComponentTags: Schema.optional(Schema.mutable(Schema.Array(Schema.String.check(Schema.isMinLength(1))))),
});

const customServiceSchema = Schema.Struct({
  customService: Schema.optional(Schema.String.check(Schema.isMinLength(1))),
});

const presetSchema = Schema.Struct({ ...designSystemFieldsSchema.fields, extends: Schema.optional(extendsSchema) });

/**
 * Workspace root config.
 *
 * `root: true` is required rather than optional. It is an identity assertion: it
 * proves the file found at the presumed workspace root really is the root config,
 * which matters because workspace root detection falls back to `process.cwd()`.
 *
 * Note `bundler` here is the bundler SERVICE override ({ customService }), not the
 * per-project bundler id string. The object type plus strict decoding turns the easy
 * mistake (`bundler: vite-react-native` at root level) into a parse error.
 */
export const styleSystemRootConfigSchema = Schema.Struct({
  root: Schema.Literal(true),
  sharedComponentTags: Schema.optional(Schema.mutable(Schema.Array(Schema.String.check(Schema.isMinLength(1))))),
  getCssClasses: Schema.optional(customServiceSchema),
  bundler: Schema.optional(customServiceSchema),
  defaults: Schema.optional(designSystemFieldsSchema),
  presets: Schema.optional(Schema.Record(Schema.String.check(Schema.isMinLength(1)), presetSchema)),
});

/**
 * Project level config. Strict decoding rejects `root`, `defaults`, and `presets`, so a
 * project config can never be mistaken for the root config or vice versa.
 */
export const styleSystemProjectConfigSchema = Schema.Struct({
  ...designSystemFieldsSchema.fields,
  extends: Schema.optional(extendsSchema),
});

/**
 * Parse with a readable error. Config files are hand authored across the whole
 * workspace, so a raw SchemaError dump is not an acceptable failure mode.
 */
export function parseOrThrow<T>(schema: Schema.ConstraintDecoder<T>, value: unknown, sourceLabel: string): T {
  const result = Schema.decodeUnknownResult(schema, { onExcessProperty: 'error' })(value);
  if (result._tag === 'Success') {
    return result.success;
  }

  const issues = SchemaIssue.makeFormatterStandardSchemaV1()(result.failure.issue)
    .issues.map(
      (issue) =>
        `  - ${issue.path && issue.path.length > 0 ? issue.path.map((part) => String(typeof part === 'object' ? part.key : part)).join('.') : '(root)'}: ${issue.message}`,
    )
    .join('\n');

  throw new Error(`Invalid style-system config in ${sourceLabel}:\n${issues}`);
}
