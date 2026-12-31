import { RecordFromPattern, StringKey, type Static, Type } from 'typebox';

import type { JsonValue } from './json';

const Json = Type.Unsafe<JsonValue>({});
const Id = Type.String({ minLength: 1, maxLength: 512 });

/** The two streaming operations a request names. `complete` and `completeSimple` stream too and keep the result. */
export const ModelGatewayOpSchema = Type.Union([Type.Literal('stream'), Type.Literal('streamSimple')]);

/**
 * One model call as the container asks for it. The model is a reference the host resolves in its own catalogue,
 * so a container cannot send a base URL or headers; options are an allowlist the host applies again.
 */
export const ModelGatewayRequestSchema = Type.Object(
  {
    op: ModelGatewayOpSchema,
    model: Type.Object({ provider: Id, id: Id }, { additionalProperties: false }),
    context: Type.Object({ messages: Type.Array(Json) }, { additionalProperties: true }),
    options: RecordFromPattern(StringKey, Json),
  },
  { additionalProperties: false },
);

/**
 * One pending call as the channel names it: metadata only. The attached host reads the request itself once,
 * through `take`, so a change to the channel never repeats every request in full.
 */
export const ModelGatewayPendingSchema = Type.Object(
  { streamId: Id, sessionId: Type.Optional(Type.String()), bytes: Type.Integer({ minimum: 0 }) },
  { additionalProperties: false },
);

/** The `model_gateway` channel payload: calls waiting for, or being answered by, the attached host. */
export const ModelGatewayChannelSchema = Type.Object({ pending: Type.Array(ModelGatewayPendingSchema) });

/** A Pi assistant event without its `partial` message, plus a patch that rebuilds it, or a gateway failure. */
export const ModelGatewayWireEventSchema = Type.Object({ type: Type.String({ minLength: 1 }) });

export const ModelGatewayProviderSchema = Type.Object({
  id: Id,
  name: Type.String(),
  configured: Type.Boolean(),
  subscription: Type.Boolean(),
  oauth: Type.Boolean(),
});

const ThinkingLevelSchema = Type.Union([
  Type.Literal('off'),
  Type.Literal('minimal'),
  Type.Literal('low'),
  Type.Literal('medium'),
  Type.Literal('high'),
  Type.Literal('xhigh'),
  Type.Literal('max'),
]);

/** The host's default model, which a container uses when its own settings name none. */
export const ModelGatewayDefaultModelSchema = Type.Object(
  { provider: Id, id: Id, thinkingLevel: Type.Optional(ThinkingLevelSchema) },
  { additionalProperties: false },
);

/** What the host tells the container about models: no credentials, no headers. */
export const ModelGatewayCatalogSchema = Type.Object({
  revision: Type.Integer({ minimum: 0 }),
  /** Every model of every type, with `headers` removed. */
  models: Type.Array(Type.Object({ id: Id, provider: Id, api: Type.String() })),
  /** `provider/id` of the chat models whose provider has auth on the host. */
  available: Type.Array(Type.String()),
  providers: Type.Array(ModelGatewayProviderSchema),
  defaultModel: Type.Optional(ModelGatewayDefaultModelSchema),
  limits: Type.Object({
    maxRequestBytes: Type.Integer({ minimum: 1 }),
    maxConcurrentStreams: Type.Integer({ minimum: 1 }),
  }),
  error: Type.Optional(Type.String()),
});

export const ModelGatewayPushResultSchema = Type.Object({
  next: Type.Integer({ minimum: 0 }),
  cancelled: Type.Optional(Type.String()),
});

export type ModelGatewayOp = Static<typeof ModelGatewayOpSchema>;
export type ModelGatewayRequest = Static<typeof ModelGatewayRequestSchema>;
export type ModelGatewayPending = Static<typeof ModelGatewayPendingSchema>;
export type ModelGatewayChannelPayload = Static<typeof ModelGatewayChannelSchema>;
export type ModelGatewayCatalog = Static<typeof ModelGatewayCatalogSchema>;
export type ModelGatewayDefaultModel = Static<typeof ModelGatewayDefaultModelSchema>;
export type ModelGatewayProvider = Static<typeof ModelGatewayProviderSchema>;
export type ModelGatewayPushResult = Static<typeof ModelGatewayPushResultSchema>;
export type ModelGatewayWireEvent = { readonly type: string } & Record<string, unknown>;
