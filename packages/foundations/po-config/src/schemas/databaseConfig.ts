import { Schema } from 'effect';

/** One database target's settings; `database:` holds the defaults and `host:` / `sessions:` override them. */
export const DatabaseTargetConfigSchema = Schema.Struct({
  adapter: Schema.optionalKey(Schema.Literals(['sqlite', 'postgres'])),
  /** The environment variable holding the connection string. */
  urlEnv: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[A-Za-z_][A-Za-z0-9_]*$/u))),
  /** A file holding the connection string: mode 0600, outside the Po database folder. */
  secretFile: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
  backupOnMigrate: Schema.optionalKey(Schema.Boolean),
  slowTxWarnMs: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
});

/** A model file the host owner wrote, relative to the folder config.yaml is in. Never a URL, and never outside it. */
export const DatabaseModelEntrySchema = Schema.Struct({
  entry: Schema.String.check(Schema.isPattern(/^\.\/(?!(?:.*\/)?\.\.?(?:\/|$))[^\\:*?"<>|\0]+\.server\.[cm]?ts$/u)),
});

/** Models by package, then logical name, then the dialect the package itself does not ship. */
export const DatabaseModelsConfigSchema = Schema.Record(
  Schema.String,
  Schema.Record(Schema.String, Schema.Struct({ postgres: Schema.optionalKey(DatabaseModelEntrySchema) })),
);

/** config.yaml `database:`. Host-only, and never a plaintext connection string. */
export const DatabaseConfigSchema = Schema.Struct({
  ...DatabaseTargetConfigSchema.fields,
  host: Schema.optionalKey(DatabaseTargetConfigSchema),
  sessions: Schema.optionalKey(DatabaseTargetConfigSchema),
  models: Schema.optionalKey(DatabaseModelsConfigSchema),
});
