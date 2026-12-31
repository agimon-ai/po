import type { PoApiScope } from '@agimon-ai/po-core/packageApi';
import { definePoPluginMethod } from '@agimon-ai/po-core/pluginProtocol';
import { RecordFromPattern, StringKey, type Static, Type } from 'typebox';

const AuthorCapabilityNameSchema = Type.String({
  minLength: 1,
  maxLength: 30,
  pattern: '^[a-z][a-z0-9_]*$',
});

export const AuthorAliasSchema = Type.String({ minLength: 1, maxLength: 64, pattern: '^[a-z][a-z0-9_-]{0,63}$' });

/** Lists canvases or the capabilities of one named canvas. */
export const AuthorDescribeToolsInputSchema = Type.Object(
  { alias: Type.Optional(AuthorAliasSchema) },
  { additionalProperties: false },
);
export type AuthorDescribeToolsInput = Static<typeof AuthorDescribeToolsInputSchema>;

/** Invokes one capability exposed by the current Author viewport. */
export const AuthorUseToolsInputSchema = Type.Object(
  {
    alias: Type.Optional(AuthorAliasSchema),
    catalogToken: Type.String({ minLength: 1, maxLength: 256 }),
    name: AuthorCapabilityNameSchema,
    arguments: RecordFromPattern(StringKey, Type.Unknown()),
  },
  { additionalProperties: false },
);
export type AuthorUseToolsInput = Static<typeof AuthorUseToolsInputSchema>;

const AuthorBridgeBase = {
  alias: AuthorAliasSchema,
  generation: Type.Number({ minimum: 0 }),
};

/** Browser-to-server lease messages, validated before Author sees the payload. */
export const AuthorBridgeMessageSchema = Type.Union([
  Type.Object({ ...AuthorBridgeBase, kind: Type.Literal('register') }, { additionalProperties: false }),
  Type.Object({ ...AuthorBridgeBase, kind: Type.Literal('release') }, { additionalProperties: false }),
  Type.Object(
    {
      ...AuthorBridgeBase,
      kind: Type.Literal('catalog'),
      ownerToken: Type.String({ minLength: 1 }),
      tools: Type.Array(
        Type.Object(
          {
            name: Type.String({ minLength: 1 }),
            label: Type.String(),
            description: Type.String(),
            inputSchema: RecordFromPattern(StringKey, Type.Unknown()),
          },
          { additionalProperties: false },
        ),
      ),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      ...AuthorBridgeBase,
      kind: Type.Literal('result'),
      ownerToken: Type.String({ minLength: 1 }),
      catalogToken: Type.String({ minLength: 1 }),
      requestId: Type.String({ minLength: 1 }),
      result: Type.Unknown(),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      ...AuthorBridgeBase,
      kind: Type.Literal('cancelled'),
      ownerToken: Type.String({ minLength: 1 }),
      catalogToken: Type.String({ minLength: 1 }),
      requestId: Type.String({ minLength: 1 }),
    },
    { additionalProperties: false },
  ),
]);

export const AuthorBridgeInputSchema = Type.Object(
  { sessionId: Type.String({ minLength: 1 }), message: AuthorBridgeMessageSchema },
  { additionalProperties: false },
);

export function authorBridgeMethod(scope: Extract<PoApiScope, 'host' | 'workspace'>) {
  return definePoPluginMethod({
    service: 'author.bridge',
    method: 'send',
    scope,
    direction: 'client-to-server',
    input: AuthorBridgeInputSchema,
    output: Type.Object({}, { additionalProperties: false }),
  });
}
