import { z } from 'zod';

const variables = z.record(z.string(), z.unknown()).default({});

const name = z.string().min(1).max(200);
const relativePath = z.string().min(1).max(200);
/** kebab-case, so a set id is also a safe folder name. */
export const scaffoldSetId = z
  .string()
  .max(64)
  .regex(/^[a-z][a-z0-9]*(-[a-z0-9]+)*$/u, 'Use kebab-case, such as weekly-report.');
const set = scaffoldSetId.optional();
/** Where paths are relative to: the checkout, or this session's artifact folder. */
const destination = z.enum(['workspace', 'artifact']).default('workspace');

/** `path` asks which templates create that workspace-relative file; `status: true` returns allowlisted agent status. */
export const scaffoldListSchema = z.strictObject({
  path: relativePath.optional(),
  kinds: z
    .array(z.enum(['feature', 'boilerplate']))
    .min(1)
    .optional(),
  status: z.boolean().optional(),
  set: scaffoldSetId.optional(),
});

export const scaffoldCreateSchema = z.strictObject({
  set,
  boilerplate: name,
  variables,
  targetFolder: relativePath.optional(),
  destination,
});

export const scaffoldAddSchema = z.strictObject({
  set,
  feature: name,
  projectPath: relativePath,
  variables,
  destination,
});

export const scaffoldSetScopeSchema = z.enum(['host', 'personal', 'workspace']);
export const scaffoldSetOriginSchema = z.enum(['builtin', 'plugin', 'host', 'personal', 'workspace']);
export const scaffoldRevIdSchema = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/u, 'Invalid revision id.');

/** Bounded so one draft cannot fill a disk: 200 files of at most 256 KiB, 2 MiB in all. */
export const scaffoldSetDraftSchema = z
  .strictObject({
    scope: scaffoldSetScopeSchema,
    id: scaffoldSetId,
    label: z.string().trim().min(1).max(80),
    description: z.string().trim().max(400),
    files: z
      .record(relativePath, z.string().max(256 * 1024))
      .refine((files) => Object.keys(files).length <= 200, 'A set holds at most 200 files.')
      .refine(
        (files) => Object.values(files).reduce((total, text) => total + text.length, 0) <= 2 * 1024 * 1024,
        'A set holds at most 2 MiB of text.',
      )
      .refine((files) => 'scaffold.yaml' in files, 'A set needs a scaffold.yaml.')
      .refine(
        (files) => Object.values(files).every((text) => !text.includes('\0')),
        'scaffold_input_invalid: File content must not contain NUL bytes.',
      ),
    sampleVariables: z.record(z.string(), z.unknown()).optional(),
  })
  .refine((draft) => !('settings.json' in draft.files), 'settings.json is reserved.');

/** The snapshot an approval binds; see `ScaffoldSetBaseline`. */
export const scaffoldSetBaselineSchema = z.strictObject({
  target: z.string().min(1),
  digest: z.string().min(1),
  impact: z.string(),
});

/** What `scaffoldAuthor.save` replays: the draft and the snapshot its approval bound. */
export const scaffoldSetSaveSchema = scaffoldSetDraftSchema.safeExtend({
  baseline: scaffoldSetBaselineSchema.optional(),
});

/** A Settings toggle: turn one set on or off for agents, at the mount's scope unless it names another it offers. */
export const scaffoldSetToggleSchema = z.strictObject({
  id: scaffoldSetId,
  enabled: z.boolean(),
  scope: scaffoldSetScopeSchema.optional(),
});

/**
 * A scaffolds folder's settings.json. `enabled` turns back on a set a level
 * below turned off: a person's own over their org, a repository over both.
 */
export const scaffoldSettingsSchema = z.object({
  disabled: z.array(z.string()).default([]),
  enabled: z.array(z.string()).default([]),
});

export const scaffoldSetRefSchema = z.strictObject({ scope: scaffoldSetScopeSchema, id: scaffoldSetId });
/** Extracts a single template draft from a composed set into an extending overlay. */
export const scaffoldTemplateDraftRefSchema = z.strictObject({
  set: scaffoldSetId,
  template: name,
  kind: z.enum(['boilerplate', 'feature']).optional(),
});
/** What `scaffoldAuthor.remove` replays: the set and the snapshot its approval bound. */
export const scaffoldSetRemoveSchema = scaffoldSetRefSchema.extend({ baseline: scaffoldSetBaselineSchema.optional() });

export const scaffoldTemplateReplacesSchema = z.strictObject({
  origin: scaffoldSetOriginSchema,
  sourceId: scaffoldSetId,
  owner: z.string().min(1).optional(),
});

const templateDefinition = z.object({
  name,
  description: z.string().default(''),
  targetFolder: z.string().optional(),
  /** Liquid for the new project's folder below targetFolder; boilerplates only. */
  folder: z.string().optional(),
  variables_schema: z
    .record(z.string(), z.unknown())
    .default({ type: 'object', properties: {}, additionalProperties: false }),
  includes: z.array(z.string()).default([]),
  instruction: z.string().default(''),
  /** Globs, relative to the project, of the files a feature creates; `scaffold.list({ path })` matches them. */
  patterns: z.array(z.string()).default([]),
  /** Where the template may be used; absent means workspace and artifact. `space` lists it in the Space picker. */
  destinations: z
    .array(z.enum(['workspace', 'artifact', 'space']))
    .min(1)
    .optional(),
  /** Explicit replacement target for an admitted stored overlay. */
  replaces: scaffoldTemplateReplacesSchema.optional(),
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
export const scaffoldConfigSchema = z
  .object({
    label: z.string().optional(),
    description: z.string().optional(),
    extends: scaffoldSetId.optional(),
    boilerplate: z.array(templateDefinition).default([]),
    features: z.array(templateDefinition).default([]),
  })
  .refine(
    (config) => !hasDuplicateNames(config.boilerplate),
    'duplicate_template_name: Duplicate boilerplate name in scaffold.yaml.',
  )
  .refine(
    (config) => !hasDuplicateNames(config.features),
    'duplicate_template_name: Duplicate feature name in scaffold.yaml.',
  );

export type ScaffoldTemplateDefinition = z.infer<typeof templateDefinition>;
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
