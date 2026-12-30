import { Type } from 'typebox';

export const McpHeadlessToolParameters = Type.Object({
  server: Type.String({ minLength: 1 }),
  tool: Type.String({ minLength: 1 }),
  arguments: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
});

/** The placeholder a session gets when the MCP tool catalog failed to mount; it takes nothing. */
export const UnavailableMcpToolParameters = Type.Object({});
