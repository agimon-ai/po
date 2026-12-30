import { ApiErrorSchema, defineApiContract, jsonApiResponses } from '@agimon-ai/po-core/apiContracts';
import { Type } from 'typebox';

const Text = Type.String();
const NullableText = Type.Union([Text, Type.Null()]);
const NullableNumber = Type.Union([Type.Number(), Type.Null()]);

const VideoShotSchema = Type.Object({
  id: NullableText,
  label: NullableText,
  start: Type.Number(),
  duration: Type.Number(),
});

const VideoTimelineSchema = Type.Object({
  durationSeconds: Type.Number(),
  fps: Type.Number(),
  width: NullableNumber,
  height: NullableNumber,
  shots: Type.Array(VideoShotSchema),
});

const VideoEditorContextSchema = Type.Object({
  path: Text,
  projectId: Text,
  studioUrl: Text,
  previewUrl: Text,
  signature: Text,
  sourceSha256: Text,
  selection: Type.Unknown(),
  selectionUpdatedAt: NullableText,
  timeline: VideoTimelineSchema,
  unresolvedMedia: Type.Optional(Type.Array(Text)),
});

const ErrorBody = Type.Object({ error: Text, code: Type.Optional(Text), suggestedName: Type.Optional(Text) });

const VideoAssetKindSchema = Type.Union(['image', 'video', 'audio'].map((kind) => Type.Literal(kind)));

const VideoAssetItemSchema = Type.Object({
  name: Text,
  href: Text,
  path: Text,
  kind: VideoAssetKindSchema,
  size: Type.Number(),
  updatedAt: Text,
});

const VideoRenderListItemSchema = Type.Object({
  name: Text,
  path: Text,
  size: Type.Number(),
  updatedAt: Text,
});

const VideoAssetsResultSchema = Type.Object({
  path: Text,
  sourceSha256: Text,
  assets: Type.Array(VideoAssetItemSchema),
  assetsTruncated: Type.Boolean(),
  renders: Type.Array(VideoRenderListItemSchema),
  rendersTruncated: Type.Boolean(),
});

const VideoImportAssetResultSchema = Type.Object({
  status: Type.Union(['copied', 'already_present', 'already_in_project'].map((status) => Type.Literal(status))),
  name: Text,
  href: Text,
  path: Text,
  source: Text,
  kind: VideoAssetKindSchema,
  size: Type.Number(),
});

const VideoRenderResultSchema = Type.Object({
  path: Text,
  jobId: Text,
  fps: Type.Number(),
  seconds: Type.Number(),
  bytes: Type.Number(),
  audioLoweredDb: NullableNumber,
});

const VideoRenderJobSchema = Type.Object({
  jobId: Text,
  path: Text,
  status: Type.Union(
    ['rendering', 'cancelling', 'complete', 'cancelled', 'cancel_requested', 'failed'].map((status) =>
      Type.Literal(status),
    ),
  ),
  startedAt: Text,
  sourceSha256: Type.Optional(Text),
  finishedAt: Type.Optional(Text),
  result: Type.Optional(VideoRenderResultSchema),
  error: Type.Optional(ErrorBody),
});

const VideoCreateProjectResultSchema = Type.Object({
  path: Text,
  folder: Text,
  slug: Text,
  files: Type.Array(Text),
});

const PathParam = { name: 'path', in: 'query' as const, required: true, schema: Text };
const TimeParam = { name: 't', in: 'query' as const, required: true, schema: Text };
const RenderBody = {
  required: true,
  contentType: 'application/json',
  schema: Type.Object(
    { path: Type.String({ minLength: 1, maxLength: 1024 }), jobId: Type.String({ format: 'uuid' }) },
    { additionalProperties: false },
  ),
};
const ImportAssetBody = {
  required: true,
  contentType: 'application/json',
  schema: Type.Object(
    {
      path: Type.String({ minLength: 1, maxLength: 1024 }),
      source: Type.String({ minLength: 1, maxLength: 1024 }),
      targetName: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
    },
    { additionalProperties: false },
  ),
};
const CreateProjectBody = {
  required: true,
  contentType: 'application/json',
  schema: Type.Object({ title: Type.String({ minLength: 1, maxLength: 120 }) }, { additionalProperties: false }),
};

const route = {
  scope: 'session' as const,
  basePath: 'video-editor',
  authentication: 'owner' as const,
};

export const apiContracts = defineApiContract({
  version: 1,
  http: [
    {
      ...route,
      id: 'videoEditor.context',
      path: '/context',
      method: 'GET',
      description:
        'Start or reuse local HyperFrames Studio for a .hyperframes.html composition (workspace path or artifact:<relative>) and return its preview URL, signature, source hash, Studio selection, and parsed timeline. 409 remote_browser when the caller is not on the host (Cache-Control: no-store).',
      parameters: [PathParam],
      responses: jsonApiResponses(VideoEditorContextSchema),
    },
    {
      ...route,
      id: 'videoEditor.frame',
      path: '/frame',
      method: 'GET',
      description:
        'Render one frame of a workspace .hyperframes.html composition at time t (seconds) as uncached image/png bytes (Cache-Control: no-store).',
      parameters: [PathParam, TimeParam],
      responses: {
        '200': { description: 'Rendered PNG frame bytes', contentType: 'image/png' },
        '400': { description: 'Invalid path or timestamp', schema: ApiErrorSchema },
        '401': { description: 'Authentication required', schema: ApiErrorSchema },
        '403': { description: 'Request is not authorized', schema: ApiErrorSchema },
        '404': { description: 'Session or composition unavailable', schema: ApiErrorSchema },
        '422': { description: 'Composition or Studio prerequisite invalid', schema: ApiErrorSchema },
        '503': { description: 'Studio unavailable or failed to render frame', schema: ApiErrorSchema },
      },
    },
    {
      ...route,
      id: 'videoEditor.renderStatus',
      path: '/render',
      method: 'GET',
      description: "The composition's host-owned render this session, or null (Cache-Control: no-store).",
      parameters: [PathParam],
      responses: jsonApiResponses(Type.Union([VideoRenderJobSchema, Type.Null()])),
    },
    {
      ...route,
      id: 'videoEditor.startRender',
      path: '/render',
      method: 'POST',
      description:
        'Start an MP4 render on the host and return at once. A repeated jobId, or a render still running, returns the stored job. Preflight refusals answer with their code.',
      body: RenderBody,
      responses: jsonApiResponses(VideoRenderJobSchema),
    },
    {
      ...route,
      id: 'videoEditor.cancelRender',
      path: '/render/cancel',
      method: 'POST',
      description: 'Cancel the render while jobId still names it; null when it does not.',
      body: RenderBody,
      responses: jsonApiResponses(Type.Union([VideoRenderJobSchema, Type.Null()])),
    },
    {
      ...route,
      id: 'videoEditor.assets',
      path: '/assets',
      method: 'GET',
      description:
        'List project assets/ media and renders/ MP4s newest-first (capped at 200 each) plus composition sourceSha256 without launching Studio (Cache-Control: no-store).',
      parameters: [PathParam],
      responses: jsonApiResponses(VideoAssetsResultSchema),
    },
    {
      ...route,
      id: 'videoEditor.importAsset',
      path: '/assets/import',
      method: 'POST',
      description:
        'Copy an admitted session artifact or workspace media file into <composition-dir>/assets/<name> without modifying originals or overwriting existing files, and without launching Studio (Cache-Control: no-store).',
      body: ImportAssetBody,
      responses: jsonApiResponses(VideoImportAssetResultSchema),
    },
    {
      ...route,
      id: 'videoEditor.createProject',
      path: '/projects',
      method: 'POST',
      description:
        'Create a new HyperFrames video project in Session artifacts via the effective video-editor scaffold set (Cache-Control: no-store).',
      body: CreateProjectBody,
      responses: jsonApiResponses(VideoCreateProjectResultSchema),
    },
  ],
  sockets: [],
  dynamic: [],
});
