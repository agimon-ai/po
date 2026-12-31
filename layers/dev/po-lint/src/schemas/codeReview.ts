import { Schema } from 'effect';

/** The cockpit's ask, validated where it enters the session from the browser. */
export const codeReviewRequestSchema = Schema.Struct({
  kind: Schema.Literals(['fix', 'rules']),
  keys: Schema.mutable(Schema.Array(Schema.String.check(Schema.isBetweenLength(1, 128)))).check(
    Schema.isBetweenLength(1, 200),
  ),
  /** The person's own words about the findings, passed to Po as written. */
  comment: Schema.optional(Schema.String.check(Schema.isMaxLength(2000))),
});
