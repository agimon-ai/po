import { RecordFromPattern, StringKey, Type, type Static, type TProperties } from 'typebox';

const Name = Type.String({ pattern: '^[A-Za-z0-9_-]{1,64}$' });
export const McpTestServerInput = Type.Object(
  {
    name: Name,
    url: Type.String({ minLength: 1 }),
    type: Type.Optional(Type.Union([Type.Literal('http'), Type.Literal('sse')])),
    headers: Type.Optional(RecordFromPattern(StringKey, Type.String())),
    oauth: Type.Optional(
      Type.Object(
        {
          clientId: Type.Optional(Type.String()),
          clientSecret: Type.Optional(Type.String()),
          scope: Type.Optional(Type.String()),
          clientName: Type.Optional(Type.String()),
        },
        { additionalProperties: false },
      ),
    ),
  },
  { additionalProperties: false },
);
export type McpTestServerInput = Static<typeof McpTestServerInput>;

const KeyValue = Type.String({ minLength: 1, maxLength: 8192, pattern: '^[\\x21-\\x7e\\x80-\\xff]+$' });
const KeySource: TProperties[] = [
  { value: KeyValue },
  { environmentVariable: Type.String({ pattern: '^[A-Za-z_][A-Za-z0-9_]*$' }) },
];
export const McpSessionServerRegistration = Type.Object(
  {
    name: Name,
    url: Type.String({ minLength: 1 }),
    type: Type.Optional(Type.Union([Type.Literal('http'), Type.Literal('sse')])),
    apiKey: Type.Union(
      KeySource.flatMap((source) => [
        Type.Object({ ...source, mode: Type.Literal('bearer') }, { additionalProperties: false }),
        Type.Object(
          {
            ...source,
            mode: Type.Literal('header'),
            name: Type.String({ pattern: "^[!#$%&'*+.^_`|~0-9A-Za-z-]+$", maxLength: 128 }),
          },
          { additionalProperties: false },
        ),
      ]),
    ),
  },
  { additionalProperties: false },
);

export const PoMcpRegistrationInput = Type.Object(
  {
    ...McpSessionServerRegistration.properties,
    apiKey: Type.Optional(McpSessionServerRegistration.properties.apiKey),
  },
  { additionalProperties: false },
);
export const McpTestServerParameters = Type.Union([
  Type.Object({ action: Type.Literal('add'), server: McpTestServerInput }, { additionalProperties: false }),
  Type.Object({ action: Type.Literal('remove'), name: Name }, { additionalProperties: false }),
  Type.Object({ action: Type.Literal('list') }, { additionalProperties: false }),
]);
