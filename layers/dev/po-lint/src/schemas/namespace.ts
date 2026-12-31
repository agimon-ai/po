import { Schema } from 'effect';

const filesSchema = Schema.mutable(Schema.Array(Schema.String.check(Schema.isBetweenLength(1, 4096)))).check(
  Schema.isBetweenLength(1, 100),
);
export const checkInputSchema = Schema.Struct({
  files: filesSchema,
  mode: Schema.optional(Schema.Literals(['rules', 'preflight', 'full'])),
});
export const patternsInputSchema = Schema.Struct({ files: filesSchema });
