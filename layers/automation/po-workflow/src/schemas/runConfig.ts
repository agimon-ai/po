import { z } from 'zod';

/** A YAML list, or one comma-separated string, as `--domains a,b` accepts. */
const nameList = z
  .union([z.string(), z.array(z.string())])
  .transform((value) =>
    (Array.isArray(value) ? value : value.split(',')).map((name) => name.trim()).filter((name) => name.length > 0),
  );

const singleName = z.string().trim().min(1);

/** Keys renamed away, by their replacement. */
export const RENAMED_RUN_CONFIG_KEYS = {
  majorMode: 'preset', // retired-name
  minorModes: 'modes', // retired-name
} as const;

const renamedKey = (key: keyof typeof RENAMED_RUN_CONFIG_KEYS) =>
  z.never({ error: `runConfig.${key} was renamed to ${RENAMED_RUN_CONFIG_KEYS[key]}` }).optional();

/** Declared so every variant refuses the renamed keys by name instead of dropping them. */
const RETIRED_RUN_CONFIG_KEYS = {
  majorMode: renamedKey('majorMode'), // retired-name
  minorModes: renamedKey('minorModes'), // retired-name
};

/**
 * The Po keys of a workflow step's `runConfig`.
 *
 * The engine treats `runConfig` as an opaque map, so this is where a typo such
 * as `prest` is caught instead of silently running on workspace defaults.
 */
export const poRunConfigSchema = z
  .object({
    ...RETIRED_RUN_CONFIG_KEYS,
    preset: singleName.optional().describe('Preset the step session runs in.'),
    modes: nameList.optional().describe('Modes activated in the step session.'),
    profile: singleName
      .nullable()
      .optional()
      .describe('Profile the step session runs as; null runs it with no profile, never the workspace default.'),
    domains: nameList.optional().describe('Domains selected for the step session. An empty list selects none.'),
    model: singleName.optional().describe('Model selector, provider/id.'),
    thinking: singleName.optional().describe('Thinking level for the model.'),
    subagentModel: singleName.optional().describe('Preferred Team subagent model, independent of the step model.'),
    subagentThinking: singleName.optional().describe('Preferred Team subagent thinking level.'),
  })
  .strict();

/**
 * The same keys for a templated step, whose `runConfig` is also the data its
 * command template reads: keys Po does not use are left to the template.
 */
export const poTemplateRunConfigSchema = poRunConfigSchema.strip();

export type PoRunConfig = z.infer<typeof poRunConfigSchema>;

/** The runConfig keys Po reads itself, the host keys `workflow.validate` checks steps against. */
export const PO_RUN_CONFIG_KEYS: readonly string[] = poRunConfigSchema
  .keyof()
  .options.filter((key) => !Object.hasOwn(RETIRED_RUN_CONFIG_KEYS, key));
