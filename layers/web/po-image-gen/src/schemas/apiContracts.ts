import { defineApiContract, jsonApiResponses } from '@agimon-ai/po-core/apiContracts';
import { Type } from 'typebox';

const Metadata = { id: Type.String(), createdAt: Type.String(), byteLength: Type.Integer() };
const Artifact = Type.Object({
  ...Metadata,
  sessionId: Type.String(),
  originalPath: Type.String(),
  sourceSha256: Type.String(),
  data: Type.String(),
  mimeType: Type.Literal('image/png'),
  offset: Type.Optional(Type.Integer({ minimum: 0 })),
});

export const apiContracts = defineApiContract({
  version: 1,
  http: [
    {
      id: 'promoteImage',
      scope: 'session',
      basePath: 'images',
      path: '/promote',
      method: 'POST',
      authentication: 'owner',
      description: 'Copy one preserved session image into session artifacts for Author.',
      body: {
        contentType: 'application/json',
        required: true,
        schema: Type.Object(
          { id: Type.String({ pattern: '^[A-Za-z0-9_-]{1,128}$' }) },
          { additionalProperties: false },
        ),
      },
      responses: jsonApiResponses(Type.Object({ sessionId: Type.String(), path: Type.String() })),
    },
    {
      id: 'listImages',
      scope: 'session',
      basePath: 'images',
      path: '/artifacts',
      method: 'GET',
      authentication: 'owner',
      description: 'List preserved images in the current session.',
      responses: jsonApiResponses(
        Type.Object({
          sessionId: Type.String(),
          items: Type.Array(Type.Object(Metadata)),
          nextCursor: Type.Union([Type.String(), Type.Null()]),
        }),
      ),
    },
    {
      id: 'readImage',
      scope: 'session',
      basePath: 'images',
      path: '/artifact',
      method: 'GET',
      authentication: 'owner',
      description: 'Read a verified preserved session image by artifact or tool call identity.',
      responses: jsonApiResponses(Artifact),
    },
  ],
  sockets: [],
  dynamic: [],
});
export default apiContracts;
