import { defineApiContract, jsonApiResponses } from '@agimon-ai/po-core/apiContracts';
import { Type } from 'typebox';

const S = Type.String();
const N = Type.Number();
const B = Type.Boolean();

const spaceCapabilitiesSchema = Type.Object({
  renameSpace: B,
  deleteSpace: B,
  writeFiles: B,
  deleteFiles: B,
  moveIn: B,
  moveOut: B,
});

const spaceSummarySchema = Type.Object({
  id: S,
  label: S,
  kind: Type.Optional(Type.Union([Type.Literal('personal'), Type.Literal('provider'), Type.Literal('custom')])),
  capabilities: Type.Optional(spaceCapabilitiesSchema),
});

const spaceTrashEntrySchema = Type.Object({
  entryId: S,
  kind: Type.Union([Type.Literal('file'), Type.Literal('folder'), Type.Literal('space')]),
  spaceId: S,
  spaceLabel: S,
  originalPath: Type.Optional(S),
  name: S,
  deletedAt: N,
  itemCount: N,
  size: N,
});

const spacePreviewSchema = Type.Object({
  path: S,
  content: S,
  mimeType: S,
  sha256: Type.Optional(S),
  etag: Type.Optional(S),
  unavailable: Type.Optional(B),
  reason: Type.Optional(S),
});

const spacePickerSessionSchema = Type.Object({
  id: S,
  name: S,
  detail: S,
  state: Type.Union([Type.Literal('running'), Type.Literal('waiting'), Type.Literal('idle')]),
  workspaceId: Type.Optional(S),
  eligible: B,
  ineligibleReason: Type.Optional(S),
});

const spaceQuery = {
  name: 'space',
  in: 'query' as const,
  required: false,
  description: 'The space id; Personal when left out.',
  schema: S,
};
const pathQuery = { name: 'path', in: 'query' as const, required: true, schema: Type.String({ minLength: 1 }) };
const digestQuery = { name: 'expectedInventoryDigest', in: 'query' as const, required: false, schema: S };
const unavailable = { '404': { description: 'The space or file is unavailable to this caller.' } };
const conflict = { '409': { description: 'Conflict with existing entry or stale digest.' } };

/** Spaces are host folders, so every route is served by the host and reached without a session. */
export const apiContracts = defineApiContract({
  version: 1,
  http: [
    {
      id: 'space.spaces',
      scope: 'host',
      basePath: 'space',
      path: '/spaces',
      method: 'GET',
      authentication: 'owner',
      description: 'List the spaces this caller may use. Personal is always first.',
      responses: jsonApiResponses(Type.Object({ spaces: Type.Array(spaceSummarySchema) })),
    },
    {
      id: 'space.templates',
      scope: 'host',
      basePath: 'space',
      path: '/templates',
      method: 'GET',
      authentication: 'owner',
      description: 'List enabled single-file templates for an admitted Space and its write capabilities.',
      parameters: [spaceQuery],
      responses: {
        ...jsonApiResponses(
          Type.Object({
            templates: Type.Array(
              Type.Object({
                set: S,
                setLabel: S,
                name: S,
                description: S,
                variablesSchema: Type.Record(S, Type.Unknown()),
              }),
            ),
            writable: B,
            canManage: B,
          }),
        ),
        ...unavailable,
      },
    },
    {
      id: 'space.fromTemplate',
      scope: 'host',
      basePath: 'space',
      path: '/from-template',
      method: 'POST',
      authentication: 'owner',
      description: 'Preview or exclusively create one file from a template in a writable Space.',
      body: {
        contentType: 'application/json',
        required: true,
        schema: Type.Intersect([
          Type.Object({ space: S, set: S, boilerplate: S, variables: Type.Record(S, Type.Unknown()) }),
          Type.Union([
            Type.Object({ preview: Type.Literal(true) }),
            Type.Object({
              expectedPath: S,
              expectedPin: Type.Optional(Type.Object({ sourceId: S, origin: S, digest: S })),
            }),
          ]),
        ]),
      },
      responses: {
        ...jsonApiResponses(
          Type.Object({
            path: S,
            pin: Type.Optional(Type.Object({ sourceId: S, origin: S, digest: S })),
          }),
        ),
        ...jsonApiResponses(Type.Object({ path: S, size: N, modifiedAt: N, sha256: S, etag: S }), 201),
        '400': { description: 'Invalid variables or path.' },
        '403': { description: 'The Space is read-only or the path is refused.' },
        ...unavailable,
        '409': { description: 'The template changed or the file already exists.' },
        '413': { description: 'The file exceeds the Space size limit.' },
      },
    },
    {
      id: 'space.createSpace',
      scope: 'host',
      basePath: 'space',
      path: '/spaces',
      method: 'POST',
      authentication: 'owner',
      description: 'Create a new custom space with a stable id and editable label.',
      body: {
        contentType: 'application/json',
        required: true,
        schema: Type.Object({ label: Type.String({ minLength: 1 }) }),
      },
      responses: { ...jsonApiResponses(Type.Object({ space: spaceSummarySchema })), ...conflict },
    },
    {
      id: 'space.renameSpace',
      scope: 'host',
      basePath: 'space',
      path: '/spaces/:id',
      method: 'PATCH',
      authentication: 'owner',
      description: 'Rename a custom space label without changing its stable id.',
      body: {
        contentType: 'application/json',
        required: true,
        schema: Type.Object({ label: Type.String({ minLength: 1 }) }),
      },
      responses: { ...jsonApiResponses(Type.Object({ space: spaceSummarySchema })), ...unavailable, ...conflict },
    },
    {
      id: 'space.deleteSpace',
      scope: 'host',
      basePath: 'space',
      path: '/spaces/:id',
      method: 'DELETE',
      authentication: 'owner',
      description: 'Soft-delete a custom space into the caller Recently deleted folder.',
      parameters: [digestQuery],
      responses: {
        ...jsonApiResponses(Type.Object({ trashEntry: spaceTrashEntrySchema })),
        ...unavailable,
        ...conflict,
      },
    },
    {
      id: 'space.list',
      scope: 'host',
      basePath: 'space',
      path: '/',
      method: 'GET',
      authentication: 'owner',
      description: "List one space's files and folders by modification time.",
      parameters: [spaceQuery],
      responses: {
        ...jsonApiResponses(
          Type.Object({
            items: Type.Array(
              Type.Object({
                path: S,
                name: S,
                size: N,
                modifiedAt: N,
                sha256: Type.Optional(S),
                etag: Type.Optional(S),
              }),
            ),
            folders: Type.Optional(Type.Array(Type.Object({ path: S, name: S, modifiedAt: N }))),
            inventoryDigest: Type.Optional(S),
            error: Type.Optional(S),
          }),
        ),
        ...unavailable,
      },
    },
    {
      id: 'space.preview',
      scope: 'host',
      basePath: 'space',
      path: '/preview',
      method: 'GET',
      authentication: 'owner',
      description: 'Read a bounded text preview of one space file.',
      parameters: [spaceQuery, pathQuery],
      responses: { ...jsonApiResponses(spacePreviewSchema), ...unavailable },
    },
    {
      id: 'space.content',
      scope: 'host',
      basePath: 'space',
      path: '/content',
      method: 'GET',
      authentication: 'owner',
      description: 'Read bounded bytes of one space file, with range and version checks.',
      parameters: [
        spaceQuery,
        pathQuery,
        { name: 'Range', in: 'header' as const, required: false, schema: S },
        { name: 'If-Match', in: 'header' as const, required: false, schema: S },
      ],
      responses: {
        '200': { description: 'File bytes.', contentType: 'application/octet-stream' },
        '206': { description: 'File byte range.', contentType: 'application/octet-stream' },
        '400': { description: 'Invalid file path.' },
        '403': { description: 'File access rejected.' },
        ...unavailable,
        '412': { description: 'File changed.' },
        '413': { description: 'File too large.' },
        '416': { description: 'Invalid byte range.' },
      },
    },
    {
      id: 'space.createFolder',
      scope: 'host',
      basePath: 'space',
      path: '/folders',
      method: 'POST',
      authentication: 'owner',
      description: 'Create an explicit folder inside a writable space.',
      body: {
        contentType: 'application/json',
        required: true,
        schema: Type.Object({ space: Type.Optional(S), path: Type.String({ minLength: 1 }) }),
      },
      responses: {
        ...jsonApiResponses(Type.Object({ folder: Type.Object({ path: S, name: S, modifiedAt: N }) })),
        ...unavailable,
        ...conflict,
      },
    },
    {
      id: 'space.writeContent',
      scope: 'host',
      basePath: 'space',
      path: '/content',
      method: 'PUT',
      authentication: 'owner',
      description: 'Create or update one space file with optional create-only or SHA-256 conditional check.',
      parameters: [
        spaceQuery,
        pathQuery,
        { name: 'X-Expected-SHA256', in: 'header' as const, required: false, schema: S },
        { name: 'X-Create-Only', in: 'header' as const, required: false, schema: S },
      ],
      responses: {
        ...jsonApiResponses(Type.Object({ path: S, size: N, modifiedAt: N, sha256: S, etag: S })),
        ...unavailable,
        ...conflict,
        '413': { description: 'File too large.' },
      },
    },
    {
      id: 'space.renameEntry',
      scope: 'host',
      basePath: 'space',
      path: '/rename',
      method: 'POST',
      authentication: 'owner',
      description: 'Rename a file or folder within one space without clobbering.',
      body: {
        contentType: 'application/json',
        required: true,
        schema: Type.Object({
          space: Type.Optional(S),
          fromPath: Type.String({ minLength: 1 }),
          toPath: Type.String({ minLength: 1 }),
        }),
      },
      responses: {
        ...jsonApiResponses(Type.Object({ path: S, kind: Type.Union([Type.Literal('file'), Type.Literal('folder')]) })),
        ...unavailable,
        ...conflict,
      },
    },
    {
      id: 'space.moveEntry',
      scope: 'host',
      basePath: 'space',
      path: '/move',
      method: 'POST',
      authentication: 'owner',
      description: 'Move a file or folder between spaces using copy+verify+delete.',
      body: {
        contentType: 'application/json',
        required: true,
        schema: Type.Object({
          fromSpace: Type.Optional(S),
          fromPath: Type.String({ minLength: 1 }),
          toSpace: Type.String({ minLength: 1 }),
          toPath: Type.Optional(S),
        }),
      },
      responses: {
        ...jsonApiResponses(Type.Object({ path: S, reference: S, partial: Type.Optional(S) })),
        ...unavailable,
        ...conflict,
      },
    },
    {
      id: 'space.deleteEntry',
      scope: 'host',
      basePath: 'space',
      path: '/content',
      method: 'DELETE',
      authentication: 'owner',
      description: 'Soft-delete a file or folder into the caller Recently deleted folder.',
      parameters: [spaceQuery, pathQuery, digestQuery],
      responses: {
        ...jsonApiResponses(Type.Object({ trashEntry: spaceTrashEntrySchema })),
        ...unavailable,
        ...conflict,
      },
    },
    {
      id: 'space.listTrash',
      scope: 'host',
      basePath: 'space',
      path: '/trash',
      method: 'GET',
      authentication: 'owner',
      description: 'List the caller private Recently deleted entries.',
      responses: jsonApiResponses(Type.Object({ entries: Type.Array(spaceTrashEntrySchema) })),
    },
    {
      id: 'space.restoreTrash',
      scope: 'host',
      basePath: 'space',
      path: '/trash/:entryId/restore',
      method: 'POST',
      authentication: 'owner',
      description: 'Restore a Recently deleted entry without overwriting live content.',
      body: {
        contentType: 'application/json',
        required: false,
        schema: Type.Object({ renameOnConflict: Type.Optional(B) }),
      },
      responses: {
        ...jsonApiResponses(
          Type.Object({
            restoredKind: Type.Union([Type.Literal('file'), Type.Literal('folder'), Type.Literal('space')]),
            spaceId: S,
            path: Type.Optional(S),
            label: Type.Optional(S),
          }),
        ),
        ...unavailable,
        ...conflict,
      },
    },
    {
      id: 'space.purgeTrash',
      scope: 'host',
      basePath: 'space',
      path: '/trash/:entryId',
      method: 'DELETE',
      authentication: 'owner',
      description: 'Permanently remove one Recently deleted entry.',
      responses: { ...jsonApiResponses(Type.Object({ ok: B })), ...unavailable },
    },
    {
      id: 'space.pickerSessions',
      scope: 'host',
      basePath: 'space',
      path: '/picker-sessions',
      method: 'POST',
      authentication: 'owner',
      description: 'List discoverable host sessions with required source-specific eligibility for one Space item.',
      body: {
        contentType: 'application/json',
        required: true,
        schema: Type.Object({ spaceId: Type.String({ minLength: 1 }), path: Type.String({ minLength: 1 }) }),
      },
      responses: {
        ...jsonApiResponses(Type.Object({ sessions: Type.Array(spacePickerSessionSchema) })),
        ...unavailable,
      },
    },
    {
      id: 'space.sessionPreview',
      scope: 'host',
      basePath: 'space',
      path: '/sessions/:sessionId/preview',
      method: 'GET',
      authentication: 'owner',
      description: 'Session-scoped Space preview deriving starter and current audience server-side.',
      parameters: [spaceQuery, pathQuery],
      responses: {
        ...jsonApiResponses(spacePreviewSchema),
        '403': { description: 'Session audience refused.' },
        ...unavailable,
      },
    },
    {
      id: 'space.sessionContent',
      scope: 'host',
      basePath: 'space',
      path: '/sessions/:sessionId/content',
      method: 'GET',
      authentication: 'owner',
      description: 'Session-scoped Space media/download deriving starter and current audience server-side.',
      parameters: [
        spaceQuery,
        pathQuery,
        { name: 'Range', in: 'header' as const, required: false, schema: S },
        { name: 'If-Match', in: 'header' as const, required: false, schema: S },
      ],
      responses: {
        '200': { description: 'File bytes.', contentType: 'application/octet-stream' },
        '206': { description: 'File byte range.', contentType: 'application/octet-stream' },
        '400': { description: 'Invalid file path.' },
        '403': { description: 'Session audience refused.' },
        ...unavailable,
        '412': { description: 'File changed.' },
        '413': { description: 'File too large.' },
        '416': { description: 'Invalid byte range.' },
      },
    },
  ],
  sockets: [],
  dynamic: [],
});
export default apiContracts;
