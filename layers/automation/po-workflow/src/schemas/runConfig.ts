import { Schema as S, SchemaGetter } from 'effect';

import { closedStruct } from './workflowSchema';

/** A YAML list, or one comma-separated string, as `--domains a,b` accepts. */
const nameList = S.Union([S.String, S.mutable(S.Array(S.String))]).pipe(
  S.decodeTo(S.mutable(S.Array(S.String)), {
    decode: SchemaGetter.transform((value) =>
      (Array.isArray(value) ? value : value.split(',')).map((name) => name.trim()).filter((name) => name.length > 0),
    ),
    encode: SchemaGetter.passthrough(),
  }),
);

const singleName = S.Trim.check(S.isMinLength(1));

/** Keys renamed away, by their replacement. */
export const RENAMED_RUN_CONFIG_KEYS = {
  majorMode: 'preset', // retired-name
  minorModes: 'modes', // retired-name
} as const;

const renamedKey = (key: keyof typeof RENAMED_RUN_CONFIG_KEYS) =>
  S.optionalKey(S.Undefined.annotate({ message: `runConfig.${key} was renamed to ${RENAMED_RUN_CONFIG_KEYS[key]}` }));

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
export const poRunConfigSchema = closedStruct({
  ...RETIRED_RUN_CONFIG_KEYS,
  preset: S.optional(singleName).annotate({ description: 'Preset the step session runs in.' }),
  modes: S.optional(nameList).annotate({ description: 'Modes activated in the step session.' }),
  profile: S.optional(S.NullOr(singleName)).annotate({
    description: 'Profile the step session runs as; null runs it with no profile, never the workspace default.',
  }),
  domains: S.optional(nameList).annotate({
    description: 'Domains selected for the step session. An empty list selects none.',
  }),
  model: S.optional(singleName).annotate({ description: 'Model selector, provider/id.' }),
  thinking: S.optional(singleName).annotate({ description: 'Thinking level for the model.' }),
  subagentModel: S.optional(singleName).annotate({
    description: 'Preferred Team subagent model, independent of the step model.',
  }),
  subagentThinking: S.optional(singleName).annotate({ description: 'Preferred Team subagent thinking level.' }),
});

/**
 * The same keys for a templated step, whose `runConfig` is also the data its
 * command template reads: keys Po does not use are left to the template.
 */
export const poTemplateRunConfigSchema = poRunConfigSchema.schema;

export type PoRunConfig = typeof poRunConfigSchema.Type;

/** The runConfig keys Po reads itself, the host keys `workflow.validate` checks steps against. */
export const PO_RUN_CONFIG_KEYS: readonly string[] = Object.keys(poRunConfigSchema.schema.fields).filter(
  (key) => !Object.hasOwn(RETIRED_RUN_CONFIG_KEYS, key),
);
