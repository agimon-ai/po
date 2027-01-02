import {
  ModelGatewayCatalogSchema,
  ModelGatewayPushResultSchema,
  ModelGatewayRequestSchema,
  ModelGatewayWireEventSchema,
} from '@agimon-ai/po-provider';
import { Type } from 'typebox';

import { MODEL_GATEWAY_CHUNK_LIMIT, MODEL_GATEWAY_METHOD, MODEL_GATEWAY_SERVICE } from '../constants/modelGateway';
import { definePoPluginMethod } from './pluginProtocol';

// The schemas moved to @agimon-ai/po-provider; forwarded until Release C. MODEL_GATEWAY_METHODS stays here.
export {
  ModelGatewayCatalogSchema,
  ModelGatewayChannelSchema,
  ModelGatewayDefaultModelSchema,
  ModelGatewayOpSchema,
  ModelGatewayPendingSchema,
  ModelGatewayProviderSchema,
  ModelGatewayPushResultSchema,
  ModelGatewayRequestSchema,
  ModelGatewayWireEventSchema,
} from '@agimon-ai/po-provider';
export type {
  ModelGatewayCatalog,
  ModelGatewayChannelPayload,
  ModelGatewayDefaultModel,
  ModelGatewayOp,
  ModelGatewayPending,
  ModelGatewayProvider,
  ModelGatewayPushResult,
  ModelGatewayRequest,
  ModelGatewayWireEvent,
} from '@agimon-ai/po-provider';

const Id = Type.String({ minLength: 1, maxLength: 512 });
const OkSchema = Type.Object({ ok: Type.Boolean() });

const GATEWAY = { service: MODEL_GATEWAY_SERVICE, scope: 'host', direction: 'client-to-server' } as const;

/** Global plugin methods a contained server mounts and its host calls through `po.hub` `invoke`. */
export const MODEL_GATEWAY_METHODS = {
  /** Names the calling connection as the gateway. Every call in flight is cancelled: it belonged to the last one. */
  attach: definePoPluginMethod({
    ...GATEWAY,
    method: MODEL_GATEWAY_METHOD.attach,
    input: Type.Object({}),
    output: Type.Object({ ok: Type.Boolean(), requestChunks: Type.Optional(Type.Literal(1)) }),
  }),
  takeChunk: definePoPluginMethod({
    ...GATEWAY,
    method: MODEL_GATEWAY_METHOD.takeChunk,
    input: Type.Object({ streamId: Id, seq: Type.Integer({ minimum: 0 }) }),
    output: Type.Object(
      {
        seq: Type.Integer({ minimum: 0 }),
        text: Type.String({ minLength: 1, maxLength: MODEL_GATEWAY_CHUNK_LIMIT }),
        done: Type.Boolean(),
      },
      { additionalProperties: false },
    ),
  }),
  /** Hands the attached host one pending request. Each stream's request is handed over once; a second take is refused. */
  take: definePoPluginMethod({
    ...GATEWAY,
    method: MODEL_GATEWAY_METHOD.take,
    input: Type.Object({ streamId: Id }),
    output: ModelGatewayRequestSchema,
  }),
  /** Appends events from `seq`. Duplicates are skipped, a gap answers the expected `next`, `done`/`error` ends. */
  push: definePoPluginMethod({
    ...GATEWAY,
    method: MODEL_GATEWAY_METHOD.push,
    input: Type.Object({
      streamId: Id,
      seq: Type.Integer({ minimum: 0 }),
      events: Type.Array(ModelGatewayWireEventSchema, { maxItems: 1024 }),
    }),
    output: ModelGatewayPushResultSchema,
  }),
  /** The host gives a call up; the container's caller gets an error. */
  cancel: definePoPluginMethod({
    ...GATEWAY,
    method: MODEL_GATEWAY_METHOD.cancel,
    input: Type.Object({ streamId: Id, reason: Type.String() }),
    output: OkSchema,
  }),
  setCatalog: definePoPluginMethod({
    ...GATEWAY,
    method: MODEL_GATEWAY_METHOD.setCatalog,
    input: ModelGatewayCatalogSchema,
    output: OkSchema,
  }),
} as const;
