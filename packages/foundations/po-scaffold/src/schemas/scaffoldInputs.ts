import { Effect, Schema } from 'effect';
import { z } from 'zod';

const variables = Schema.Record(Schema.String, Schema.Unknown).pipe(
  Schema.withDecodingDefault(Effect.sync(() => ({}))),
);

const name = Schema.String.check(Schema.isBetweenLength(1, 200));
const relativePath = Schema.String.check(Schema.isBetweenLength(1, 200));
/** kebab-case, so a set id is also a safe folder name. */
export const scaffoldSetId = Schema.String.check(Schema.isMaxLength(64)).check(
  Schema.isPattern(/^[a-z][a-z0-9]*(-[a-z0-9]+)*$/u, { message: 'Use kebab-case, such as weekly-report.' }),
);
const set = Schema.optional(scaffoldSetId);
/** Where paths are relative to: the checkout, or this session's artifact folder. */
const destination = Schema.Literals(['workspace', 'artifact']).pipe(
  Schema.withDecodingDefault(Effect.succeed('workspace')),
);

/** `path` asks which templates create that workspace-relative file; `status: true` returns allowlisted agent status. */
export const scaffoldListSchema = Schema.Struct({
  path: Schema.optional(relativePath),
  kinds: Schema.optional(
    Schema.mutable(Schema.Array(Schema.Literals(['feature', 'boilerplate']))).check(Schema.isMinLength(1)),
  ),
  status: Schema.optional(Schema.Boolean),
  set: Schema.optional(scaffoldSetId),
});

export const scaffoldCreateSchema = Schema.Struct({
  set,
  boilerplate: name,
  variables,
  targetFolder: Schema.optional(relativePath),
  destination,
});

export const scaffoldAddSchema = Schema.Struct({
  set,
  feature: name,
  projectPath: relativePath,
  variables,
  destination,
});

export const scaffoldSetScopeSchema = Schema.Literals(['host', 'personal', 'workspace']);
export const scaffoldSetOriginSchema = Schema.Literals(['builtin', 'plugin', 'host', 'personal', 'workspace']);
export const scaffoldRevIdSchema = Schema.String.check(
  Schema.isPattern(/^[a-z0-9][a-z0-9_-]{0,63}$/u, { message: 'Invalid revision id.' }),
);

/** Bounded so one draft cannot fill a disk: 200 files of at most 256 KiB, 2 MiB in all. */
export const scaffoldSetDraftSchema = Schema.Struct({
  scope: scaffoldSetScopeSchema,
  id: scaffoldSetId,
  label: Schema.Trim.check(Schema.isBetweenLength(1, 80)),
  description: Schema.Trim.check(Schema.isMaxLength(400)),
  files: Schema.Record(Schema.String, Schema.String.check(Schema.isMaxLength(256 * 1024)))
    .check(Schema.isPropertyNames(relativePath))
    .check(Schema.makeFilter((files) => !('settings.json' in files), { message: 'settings.json is reserved.' }))
    .check(
      Schema.makeFilter((files) => Object.keys(files).length <= 200, { message: 'A set holds at most 200 files.' }),
    )
    .check(
      Schema.makeFilter(
        (files) => Object.values(files).reduce((total, text) => total + text.length, 0) <= 2 * 1024 * 1024,
        { message: 'A set holds at most 2 MiB of text.' },
      ),
    )
    .check(Schema.makeFilter((files) => 'scaffold.yaml' in files, { message: 'A set needs a scaffold.yaml.' }))
    .check(
      Schema.makeFilter((files) => Object.values(files).every((text) => !text.includes('\0')), {
        message: 'scaffold_input_invalid: File content must not contain NUL bytes.',
      }),
    ),
  sampleVariables: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
});

/** The snapshot an approval binds; see `ScaffoldSetBaseline`. */
export const scaffoldSetBaselineSchema = Schema.Struct({
  target: Schema.String.check(Schema.isMinLength(1)),
  digest: Schema.String.check(Schema.isMinLength(1)),
  impact: Schema.String,
});

/** What `scaffoldAuthor.save` replays: the draft and the snapshot its approval bound. */
export const scaffoldSetSaveSchema = Schema.Struct({
  ...scaffoldSetDraftSchema.fields,
  baseline: Schema.optional(scaffoldSetBaselineSchema),
});

/** A Settings toggle: turn one set on or off for agents, at the mount's scope unless it names another it offers. */
export const scaffoldSetToggleSchema = Schema.Struct({
  id: scaffoldSetId,
  enabled: Schema.Boolean,
  scope: Schema.optional(scaffoldSetScopeSchema),
});

/**
 * A scaffolds folder's settings.json. `enabled` turns back on a set a level
 * below turned off: a person's own over their org, a repository over both.
 */
export const scaffoldSettingsSchema = Schema.Struct({
  disabled: Schema.mutable(Schema.Array(Schema.String)).pipe(Schema.withDecodingDefault(Effect.sync(() => []))),
  enabled: Schema.mutable(Schema.Array(Schema.String)).pipe(Schema.withDecodingDefault(Effect.sync(() => []))),
});

export const scaffoldSetRefSchema = Schema.Struct({ scope: scaffoldSetScopeSchema, id: scaffoldSetId });
/** Extracts a single template draft from a composed set into an extending overlay. */
export const scaffoldTemplateDraftRefSchema = Schema.Struct({
  set: scaffoldSetId,
  template: name,
  kind: Schema.optional(Schema.Literals(['boilerplate', 'feature'])),
});
/** What `scaffoldAuthor.remove` replays: the set and the snapshot its approval bound. */
export const scaffoldSetRemoveSchema = Schema.Struct({
  ...scaffoldSetRefSchema.fields,
  baseline: Schema.optional(scaffoldSetBaselineSchema),
});

const replacement = Schema.Struct({
  origin: scaffoldSetOriginSchema,
  sourceId: scaffoldSetId,
  owner: Schema.optional(Schema.String.check(Schema.isMinLength(1))),
});

export const scaffoldTemplateReplacesSchema = Schema.StructWithRest(replacement, [
  Schema.Record(Schema.String, Schema.Unknown),
]).check(Schema.isPropertyNames(Schema.Literals(Object.keys(replacement.fields))));

const templateDefinition = Schema.Struct({
  name,
  description: Schema.String.pipe(Schema.withDecodingDefault(Effect.succeed(''))),
  targetFolder: Schema.optional(Schema.String),
  /** Liquid for the new project's folder below targetFolder; boilerplates only. */
  folder: Schema.optional(Schema.String),
  variables_schema: Schema.Record(Schema.String, Schema.Unknown).pipe(
    Schema.withDecodingDefault(Effect.sync(() => ({ type: 'object', properties: {}, additionalProperties: false }))),
  ),
  includes: Schema.mutable(Schema.Array(Schema.String)).pipe(Schema.withDecodingDefault(Effect.sync(() => []))),
  instruction: Schema.String.pipe(Schema.withDecodingDefault(Effect.succeed(''))),
  /** Globs, relative to the project, of the files a feature creates; `scaffold.list({ path })` matches them. */
  patterns: Schema.mutable(Schema.Array(Schema.String)).pipe(Schema.withDecodingDefault(Effect.sync(() => []))),
  /** Where the template may be used; absent means workspace and artifact. `space` lists it in the Space picker. */
  destinations: Schema.optional(
    Schema.mutable(Schema.Array(Schema.Literals(['workspace', 'artifact', 'space']))).check(Schema.isMinLength(1)),
  ),
  /** Explicit replacement target for an admitted stored overlay. */
  replaces: Schema.optional(scaffoldTemplateReplacesSchema),
});

const hasDuplicateNames = (items: readonly { readonly name: string }[]): boolean => {
  const seen = new Set<string>();
  for (const item of items) {
    if (seen.has(item.name)) return true;
    seen.add(item.name);
  }
  return false;
};

/** A template set's scaffold.yaml, with the defaults the engine relies on. */
export const scaffoldConfigSchema = Schema.Struct({
  label: Schema.optional(Schema.String),
  description: Schema.optional(Schema.String),
  extends: Schema.optional(scaffoldSetId),
  boilerplate: Schema.mutable(Schema.Array(templateDefinition)).pipe(Schema.withDecodingDefault(Effect.sync(() => []))),
  features: Schema.mutable(Schema.Array(templateDefinition)).pipe(Schema.withDecodingDefault(Effect.sync(() => []))),
})
  .check(
    Schema.makeFilter((config) => !hasDuplicateNames(config.boilerplate), {
      message: 'duplicate_template_name: Duplicate boilerplate name in scaffold.yaml.',
    }),
  )
  .check(
    Schema.makeFilter((config) => !hasDuplicateNames(config.features), {
      message: 'duplicate_template_name: Duplicate feature name in scaffold.yaml.',
    }),
  );

export type ScaffoldTemplateDefinition = typeof templateDefinition.Type;
/** Validates `variables` against a template's declared JSON Schema and applies its defaults. */
export function parseScaffoldVariables(
  template: string,
  jsonSchema: Record<string, unknown>,
  value: Record<string, unknown>,
): Record<string, unknown> {
  const parsed = z.fromJSONSchema(jsonSchema).safeParse(value);
  if (!parsed.success) throw new Error(`Invalid variables for ${template}:\n${z.prettifyError(parsed.error)}`);
  return parsed.data as Record<string, unknown>;
}
