import { Schema } from 'effect';

export const severitySchema = Schema.Literals(['error', 'warn', 'off']);

export const ruleOptionsSchema = Schema.Record(Schema.String, Schema.MutableJson);

/** A scalar changes severity only; a tuple also replaces the complete option object. */
export const ruleSettingSchema = Schema.Union([
  severitySchema,
  Schema.mutable(Schema.Tuple([severitySchema, ruleOptionsSchema])),
]);

export const ruleDefinitionSchema = Schema.Struct({
  rule: Schema.String,
  rationale: Schema.String,
  preflight: Schema.mutableKey(Schema.optional(Schema.Boolean)),
  passExamples: Schema.optional(Schema.mutable(Schema.Array(Schema.String))),
  failExamples: Schema.optional(Schema.mutable(Schema.Array(Schema.String))),
});
export const patternDefinitionSchema = Schema.Struct({
  description: Schema.String,
  includes: Schema.mutable(Schema.Array(Schema.String)),
});

export const boundaryConfigSchema = Schema.Struct({
  id: Schema.optional(Schema.String),
  name: Schema.String,
  pattern: Schema.String,
  allowedImports: Schema.optional(Schema.mutable(Schema.Array(Schema.String))),
});

export const overrideConfigSchema = Schema.Struct({
  files: Schema.mutable(Schema.Array(Schema.String)),
  rules: Schema.Record(Schema.String, ruleSettingSchema),
});

const ruleIdSchema = Schema.String.check(Schema.isPattern(/^[\w.-]{1,128}$/u));
const factTextSchema = Schema.String.check(Schema.isBetweenLength(1, 512));
const reviewProseSchema = Schema.String.check(Schema.isBetweenLength(1, 4000));

/**
 * A prose rule for any reviewed operation. `match.subject` names the domain (`email.send`, `release.publish`);
 * every `match.facts` key must be present and match one of its case-insensitive globs (`*` matches any value).
 * `before` is checked before the operation runs, `after` against its rendered result.
 */
// Review rules reject extra fields even inside the otherwise extensible config.
function reviewStruct<const Fields extends Schema.Struct.Fields>(fields: Fields) {
  return Schema.StructWithRest(Schema.Struct(fields), [Schema.Record(Schema.String, Schema.Unknown)]).check(
    Schema.isPropertyNames(Schema.Literals(Object.keys(fields))),
  );
}
export const reviewRuleSchema = reviewStruct({
  severity: Schema.Literals(['error', 'warn', 'human']),
  match: reviewStruct({
    subject: ruleIdSchema,
    facts: Schema.optional(
      Schema.Record(
        Schema.String,
        Schema.Union([factTextSchema, Schema.mutable(Schema.Array(factTextSchema)).check(Schema.isMinLength(1))]),
      ).check(Schema.isPropertyNames(Schema.String.check(Schema.isPattern(/^[\w.-]{1,64}$/u)))),
    ),
  }),
  before: Schema.optional(reviewProseSchema),
  after: Schema.optional(reviewProseSchema),
  unavailable: Schema.optional(Schema.Literals(['allow', 'block'])),
  escalateAfter: Schema.optional(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).check(Schema.isLessThanOrEqualTo(10)),
  ),
  /** provider/modelId tried before the configured review models. */
  model: Schema.optional(Schema.String.check(Schema.isPattern(/^[^/\s]+\/.+$/u))),
})
  .check(
    Schema.makeFilter((rule) => rule.before !== undefined || rule.after !== undefined, {
      message: 'A review rule needs before, after, or both.',
    }),
  )
  .check(
    Schema.makeFilter((rule) => rule.severity !== 'human' || (rule.before !== undefined && rule.after === undefined), {
      message: 'A human rule needs before and cannot have after: the person decides before the operation runs.',
    }),
  )
  .check(
    Schema.makeFilter((rule) => rule.unavailable === undefined || rule.severity === 'error', {
      message: 'unavailable is only accepted on error rules.',
    }),
  )
  .check(
    Schema.makeFilter((rule) => rule.escalateAfter === undefined || rule.severity === 'error', {
      message: 'escalateAfter is only accepted on error rules.',
    }),
  );

export const reviewRuleSettingSchema = Schema.Union([Schema.Literal('off'), reviewRuleSchema]);

export const vibeLintConfigSchema = Schema.Struct({
  root: Schema.optional(Schema.Boolean),
  plugins: Schema.optional(Schema.mutable(Schema.Array(Schema.String))),
  extends: Schema.mutableKey(Schema.optional(Schema.mutable(Schema.Array(Schema.String)))),
  patterns: Schema.optional(Schema.Record(Schema.String, patternDefinitionSchema)),
  rules: Schema.optional(Schema.Record(Schema.String, ruleSettingSchema)),
  overrides: Schema.optional(Schema.mutable(Schema.Array(overrideConfigSchema))),
  boundaries: Schema.optional(Schema.mutable(Schema.Array(boundaryConfigSchema))),
  // Glob patterns matched relative to configRoot; "!" prefix re-includes (last match wins)
  ignore: Schema.optional(Schema.mutable(Schema.Array(Schema.String))),
  /** Review rules for any operation, by id. */
  reviews: Schema.optional(
    Schema.Record(Schema.String, reviewRuleSettingSchema).check(Schema.isPropertyNames(ruleIdSchema)),
  ),
  // CLI reviewer configuration is not used by the Po runtime.
  llm: Schema.optional(Schema.Unknown),
});
