import { Effect, Schema } from 'effect';

const path = Schema.String.check(Schema.isBetweenLength(1, 512)).check(
  Schema.makeFilter(
    (file) =>
      !/[\\:%]/u.test(file) &&
      !Array.from(file).some((char) => char.charCodeAt(0) < 32) &&
      file.split('/').every((part) => part && part !== '.' && part !== '..'),
  ),
);
const files = Schema.mutable(Schema.Array(path))
  .check(Schema.isBetweenLength(1, 100))
  .check(Schema.makeFilter((items) => new Set(items).size === items.length));
const mode = Schema.Literals(['rules', 'preflight', 'full']);
export const requestSchema = Schema.Struct({
  files,
  mode: mode.pipe(Schema.withDecodingDefault(Effect.succeed('full'))),
});
const identifier = Schema.String.check(Schema.isBetweenLength(1, 256)).check(Schema.isTrimmed());
const identity = {
  abi: Schema.Literal(1),
  snapshotId: identifier,
  revision: identifier,
  configHash: identifier,
  rulesHash: identifier,
};
const severity = Schema.Literals(['warn', 'error']);
export const snapshotSchema = Schema.Union([
  Schema.Struct({
    ...identity,
    tier: Schema.Literal('portable'),
    rule: Schema.Literal('lint/coverage@1'),
    severity,
    // Only literal pattern includes, not executable rules or workspace globs.
    includes: Schema.mutable(Schema.Array(path.check(Schema.isPattern(/^[a-zA-Z0-9_./-]+$/u)))).check(
      Schema.isMaxLength(256),
    ),
  }),
  Schema.Struct({ ...identity, tier: Schema.Literal('project') }),
]);
export const resultSchema = Schema.Struct({
  ...identity,
  mode,
  status: Schema.Literal('complete'),
  filesReviewed: files,
  violations: Schema.mutable(
    Schema.Array(
      Schema.Struct({
        file: path,
        severity,
        message: Schema.Trim.check(Schema.isBetweenLength(1, 2048)),
        ruleId: Schema.Trim.check(Schema.isBetweenLength(1, 128)),
        line: Schema.optional(Schema.Int.check(Schema.isGreaterThan(0))),
      }),
    ),
  ).check(Schema.isMaxLength(100)),
});
