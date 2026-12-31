import { Schema, SchemaGetter } from 'effect';

const Dependency = Schema.Struct({ specifier: Schema.String, version: Schema.String });
const DependencyMap = Schema.Record(Schema.String, Dependency);
const VersionMap = Schema.Record(Schema.String, Schema.String);

const Importer = Schema.StructWithRest(
  Schema.Struct({
    dependencies: Schema.optional(DependencyMap),
    devDependencies: Schema.optional(DependencyMap),
    optionalDependencies: Schema.optional(DependencyMap),
  }),
  [Schema.Record(Schema.String, Schema.Unknown)],
);

const Snapshot = Schema.StructWithRest(
  Schema.Struct({
    dependencies: Schema.optional(VersionMap),
    optionalDependencies: Schema.optional(VersionMap),
  }),
  [Schema.Record(Schema.String, Schema.Unknown)],
);

/** Validates only what the pruner walks; unknown keys (settings, overrides, patches) pass through. */
export const PnpmLockfile = Schema.StructWithRest(
  Schema.Struct({
    lockfileVersion: Schema.Union([Schema.String, Schema.Finite]).pipe(
      Schema.decodeTo(Schema.String, { decode: SchemaGetter.transform(String), encode: SchemaGetter.passthrough() }),
    ),
    importers: Schema.Record(Schema.String, Importer),
    packages: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
    snapshots: Schema.optional(Schema.Record(Schema.String, Snapshot)),
  }),
  [Schema.Record(Schema.String, Schema.Unknown)],
);
