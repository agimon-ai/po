import { defineApiContract, jsonApiResponses } from '@agimon-ai/po-core/apiContracts';
import { Type } from 'typebox';

const S = Type.String();
const N = Type.Number();
const ArtifactItemSchema = Type.Object({ path: S, name: S, size: N, modifiedAt: N });
export const ArtifactsPayloadSchema = Type.Object({
  items: Type.Array(ArtifactItemSchema),
  temporaryRoot: Type.Optional(S),
  error: Type.Optional(S),
  /** The folder holds more entries than one scan visits, so `items` is partial. */
  truncated: Type.Optional(Type.Literal(true)),
  /** Present only while po-space is bound: the spaces a file can move to. */
  spaces: Type.Optional(Type.Array(Type.Object({ id: S, label: S }))),
});
const scopeQuery = {
  name: 'scope',
  in: 'query' as const,
  required: false,
  schema: Type.Union([Type.Literal('artifacts'), Type.Literal('temporary')]),
};
const query = [
  { name: 'path', in: 'query' as const, required: true, schema: Type.String({ minLength: 1 }) },
  scopeQuery,
];
/** The session reads its own folder and its temporary files. */
const readRoutes = () => {
  const id = 'artifacts';
  const scope = 'session' as const;
  const folder = 'the current session artifact folder';
  return [
    {
      id: `${id}.list`,
      scope,
      basePath: 'artifacts',
      path: '/',
      method: 'GET' as const,
      authentication: 'owner' as const,
      description: `List files in ${folder} by modification time.`,
      parameters: [scopeQuery],
      responses: jsonApiResponses(ArtifactsPayloadSchema),
    },
    {
      id: `${id}.preview`,
      scope,
      basePath: 'artifacts',
      path: '/preview',
      method: 'GET' as const,
      authentication: 'owner' as const,
      description: `Read bounded text preview from ${folder}.`,
      parameters: query,
      responses: jsonApiResponses(
        Type.Object({
          path: S,
          content: S,
          mimeType: S,
          unavailable: Type.Optional(Type.Boolean()),
          reason: Type.Optional(S),
        }),
      ),
    },
    {
      id: `${id}.content`,
      scope,
      basePath: 'artifacts',
      path: '/content',
      method: 'GET' as const,
      authentication: 'owner' as const,
      description: `Read bounded bytes from ${folder}, with range and version checks.`,
      parameters: [
        ...query,
        { name: 'preview', in: 'query' as const, required: false, schema: Type.Literal('image') },
        { name: 'Range', in: 'header' as const, required: false, schema: S },
        { name: 'If-Match', in: 'header' as const, required: false, schema: S },
      ],
      responses: {
        '200': { description: 'Artifact bytes.', contentType: 'application/octet-stream' },
        '206': { description: 'Artifact byte range.', contentType: 'application/octet-stream' },
        '400': { description: 'Invalid artifact path.' },
        '403': { description: 'Artifact access rejected.' },
        '404': { description: 'Artifact missing.' },
        '412': { description: 'Artifact changed.' },
        '413': { description: 'Artifact too large.' },
        '416': { description: 'Invalid byte range.' },
      },
    },
  ];
};
export const apiContracts = defineApiContract({
  version: 1,
  dynamic: [],
  http: [
    ...readRoutes(),
    {
      id: 'artifacts.move',
      scope: 'session',
      basePath: 'artifacts',
      path: '/move',
      method: 'POST',
      authentication: 'owner',
      description: 'Move one current-session artifact into a space, Personal unless named. It never overwrites.',
      body: {
        required: true,
        contentType: 'application/json',
        schema: Type.Object({ path: Type.String({ minLength: 1 }), space: Type.Optional(S) }),
      },
      responses: {
        ...jsonApiResponses(Type.Object({ path: S, reference: S, partial: Type.Optional(S) })),
        '404': { description: 'The space is unavailable to this caller.' },
        '409': { description: 'The space already has a file with this name.' },
        '503': { description: 'Spaces are not installed on this host.' },
      },
    },
    {
      id: 'artifacts.actions',
      scope: 'session',
      basePath: 'artifacts',
      path: '/actions',
      method: 'GET',
      authentication: 'owner',
      description: 'Report whether desktop reveal and temporary share links are available for this caller and host.',
      responses: jsonApiResponses(Type.Object({ reveal: Type.Boolean(), share: Type.Boolean() })),
    },
    {
      id: 'artifacts.reveal',
      scope: 'session',
      basePath: 'artifacts',
      path: '/reveal',
      method: 'POST',
      authentication: 'owner',
      description: 'Reveal one current-session artifact in the local desktop file browser.',
      body: {
        required: true,
        contentType: 'application/json',
        schema: Type.Object({ path: Type.String({ minLength: 1 }) }),
      },
      responses: {
        ...jsonApiResponses(Type.Object({ ok: Type.Literal(true) })),
        '400': { description: 'Invalid artifact path.' },
        '403': { description: 'Artifact reveal rejected.' },
        '404': { description: 'Artifact missing.' },
        '503': { description: 'Desktop reveal is unavailable on this host.' },
      },
    },
    {
      id: 'artifacts.share',
      scope: 'session',
      basePath: 'artifacts',
      path: '/share',
      method: 'POST',
      authentication: 'owner',
      description: 'Create a temporary download link for one current-session artifact.',
      body: {
        required: true,
        contentType: 'application/json',
        schema: Type.Object({ path: Type.String({ minLength: 1 }) }),
      },
      responses: {
        ...jsonApiResponses(Type.Object({ url: S, expiresAt: N, maxDownloads: N })),
        '400': { description: 'Invalid artifact path.' },
        '403': { description: 'Artifact share rejected.' },
        '404': { description: 'Artifact missing.' },
        '413': { description: 'Artifact too large.' },
        '429': { description: 'Too many active temporary share links.' },
        '503': { description: 'Temporary share links are unavailable on this host.' },
      },
    },
  ],
  sockets: (['host', 'workspace'] as const).map((scope) => ({
    id: 'artifacts.channel',
    scope,
    service: 'po.hub',
    member: 'artifacts',
    kind: 'channel',
    direction: 'server-to-client',
    description: 'Current-session artifact metadata and the spaces a file can move to, in the hub frame payload.',
    input: ArtifactsPayloadSchema,
  })),
});
export default apiContracts;
