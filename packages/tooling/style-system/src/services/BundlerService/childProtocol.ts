import { Schema } from 'effect';

export const bundlerKeySchema = Schema.Literals(['vite-react', 'vite-react-native']);
export type ChildBundlerKey = typeof bundlerKeySchema.Type;

const renderOptions = Schema.Struct({
  componentPath: Schema.String.check(Schema.isMinLength(1)),
  storyName: Schema.String.check(Schema.isMinLength(1)),
  appPath: Schema.String.check(Schema.isMinLength(1)),
  args: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
  themePath: Schema.optional(Schema.String),
  darkMode: Schema.optional(Schema.Boolean),
  cssFiles: Schema.optional(Schema.mutable(Schema.Array(Schema.String))),
  rootComponent: Schema.optional(Schema.String),
  unistylesConfig: Schema.optional(Schema.String),
});
const id = Schema.Int.check(Schema.isGreaterThan(0));
export const childRequestSchema = Schema.Union([
  Schema.Struct({
    id,
    method: Schema.Literal('initialize'),
    params: Schema.Struct({ bundler: bundlerKeySchema, workspaceRoot: Schema.optional(Schema.String) }),
  }),
  Schema.Struct({ id, method: Schema.Literal('startDevServer'), params: Schema.String.check(Schema.isMinLength(1)) }),
  Schema.Struct({ id, method: Schema.Literal('serveComponent'), params: renderOptions }),
  Schema.Struct({ id, method: Schema.Literal('prerenderComponent'), params: renderOptions }),
  Schema.Struct({ id, method: Schema.Literal('cleanup'), params: Schema.Null }),
]);
export type ChildRequest = typeof childRequestSchema.Type;
export type ChildMethod = ChildRequest['method'];

export const childStateSchema = Schema.Struct({
  url: Schema.NullOr(Schema.String),
  port: Schema.NullOr(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).check(Schema.isLessThanOrEqualTo(65535))),
  appPath: Schema.NullOr(Schema.String),
});
export type ChildState = typeof childStateSchema.Type;
export const childReplySchema = Schema.Union([
  Schema.Struct({ id, ok: Schema.Literal(true), result: Schema.Unknown, state: childStateSchema }),
  Schema.Struct({
    id,
    ok: Schema.Literal(false),
    error: Schema.Struct({ name: Schema.String, message: Schema.String, stack: Schema.optional(Schema.String) }),
    state: childStateSchema,
  }),
]);
export const childResultSchemas = {
  initialize: Schema.Null,
  startDevServer: Schema.Struct({
    url: Schema.String,
    port: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).check(Schema.isLessThanOrEqualTo(65535)),
  }),
  serveComponent: Schema.Struct({
    url: Schema.String,
    htmlFilePath: Schema.optional(Schema.String),
    htmlContent: Schema.optional(Schema.String),
  }),
  prerenderComponent: Schema.Struct({ htmlFilePath: Schema.String.check(Schema.isMinLength(1)) }),
  cleanup: Schema.Null,
} as const;
