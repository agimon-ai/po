import { Type, type Static } from 'typebox';

const Id = Type.String({ minLength: 1, maxLength: 512 });
const NumberValue = Type.Number({ minimum: 0 });
export const SharedModelSchema = Type.Object(
  {
    id: Id,
    name: Type.String({ maxLength: 512 }),
    reasoning: Type.Boolean(),
    input: Type.Array(Type.Literal('text'), { minItems: 1, maxItems: 1 }),
    contextWindow: NumberValue,
    maxTokens: NumberValue,
    cost: Type.Object({ input: NumberValue, output: NumberValue, cacheRead: NumberValue, cacheWrite: NumberValue }),
  },
  { additionalProperties: false },
);
export const GatewayCatalogSchema = Type.Object(
  {
    machineName: Type.String({ minLength: 1, maxLength: 256 }),
    providers: Type.Array(
      Type.Object(
        {
          id: Id,
          name: Type.String({ maxLength: 512 }),
          models: Type.Array(SharedModelSchema, { maxItems: 4096 }),
        },
        { additionalProperties: false },
      ),
      { maxItems: 512 },
    ),
  },
  { additionalProperties: false },
);
export const GatewaySettingsSchema = Type.Object({
  editable: Type.Boolean(),
  providers: Type.Array(Type.Object({ id: Id, shared: Type.Boolean() })),
  peers: Type.Array(
    Type.Object({
      hostId: Id,
      machineName: Type.Optional(Type.String()),
      status: Type.Union([Type.Literal('ok'), Type.Literal('unreachable'), Type.Literal('no-https')]),
    }),
  ),
});
export const SharingWriteSchema = Type.Object({ shared: Type.Boolean() }, { additionalProperties: false });
export type GatewayCatalog = Static<typeof GatewayCatalogSchema>;
export type GatewaySettings = Static<typeof GatewaySettingsSchema>;
