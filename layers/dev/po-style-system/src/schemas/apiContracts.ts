import { defineApiContract, jsonApiResponses } from '@agimon-ai/po-core/apiContracts';
import { Type } from 'typebox';

import { PersonDisposition, StoryRequest } from '../services/storyReviewRequests/type';

const StringSchema = Type.String();
const RenderImageMetadataSchema = Type.Object({
  id: StringSchema,
  label: StringSchema,
  createdAt: StringSchema,
  byteLength: Type.Integer(),
  width: Type.Integer(),
  height: Type.Integer(),
  componentName: StringSchema,
  appPath: StringSchema,
  storyName: Type.Optional(StringSchema),
  darkMode: Type.Optional(Type.Boolean()),
});
export const STYLE_REVIEW_CHANNEL = 'style_review';
const count = Type.Integer({ minimum: 0 });
export const StoryRevision = Type.Object(
  {
    reviewId: StringSchema,
    artifactId: StringSchema,
    status: StringSchema,
    revision: count,
    findingCounts: Type.Object({ error: count, warn: count, human: count }, { additionalProperties: false }),
    targetApprovalStatus: Type.Union(
      [
        'none',
        'pending',
        'approved-applying',
        'approved',
        'denied',
        'cancelled',
        'failed',
        'interrupted-unverified',
        'stale',
      ].map((value) => Type.Literal(value)),
    ),
    stale: Type.Boolean(),
  },
  { additionalProperties: false },
);
export const RequestBody = Type.Omit(StoryRequest, ['reviewId'], { additionalProperties: false });
export const DispositionBody = Type.Omit(PersonDisposition, ['reviewId'], { additionalProperties: false });
const review = Type.Object({
  ...StoryRevision.properties,
  capturedAt: count,
  provenance: Type.Object({
    storyPath: StringSchema,
    storyExport: StringSchema,
    renderHostPath: StringSchema,
    frameManifest: Type.Array(Type.Object({ frameId: StringSchema, sha256: StringSchema })),
  }),
  findings: Type.Array(
    Type.Object({ findingId: StringSchema, ruleId: StringSchema, message: StringSchema, severity: StringSchema }),
  ),
  evaluations: Type.Array(Type.Object({})),
  dispositions: Type.Array(Type.Object({})),
  humanApproval: Type.Literal('not-granted'),
  reason: Type.Optional(StringSchema),
  approvalId: Type.Optional(StringSchema),
  contentDigest: Type.Optional(StringSchema),
  inspection: Type.Optional(
    Type.Object({
      revisionDirExists: Type.Boolean(),
      manifestFound: Type.Boolean(),
      manifestReadable: Type.Boolean(),
      priorVerifiedBaselineUntouched: Type.Literal(true),
    }),
  ),
});
const session = { scope: 'session', basePath: 'story-review', authentication: 'owner' } as const;
const id = { name: 'id', in: 'path', required: true, schema: StringSchema } as const;
const single = { ...session, parameters: [id] };
export const apiContracts = defineApiContract({
  version: 1,
  sockets: (['host', 'workspace'] as const).map((scope) => ({
    id: 'story-review.channel',
    scope,
    service: 'po.hub',
    member: STYLE_REVIEW_CHANNEL,
    kind: 'channel' as const,
    direction: 'server-to-client' as const,
    description: 'Compact Story review revision for one session artifact.',
    input: StoryRevision,
  })),
  dynamic: [],
  http: [
    {
      ...session,
      id: 'story-review.list',
      method: 'GET',
      path: '/reviews',
      description: 'Rehydrate Story reviews for this session checkout.',
      responses: jsonApiResponses(Type.Object({ sessionId: StringSchema, items: Type.Array(review) })),
    },
    {
      ...single,
      id: 'story-review.detail',
      method: 'GET',
      path: '/reviews/{id}',
      description: 'Inspect a saved Story review.',
      responses: jsonApiResponses(review),
    },
    {
      ...single,
      id: 'story-review.frame',
      method: 'GET',
      path: '/reviews/{id}/frames/{frameId}',
      parameters: [id, { ...id, name: 'frameId' }],
      description: 'Read digest-verified Story evidence.',
      responses: {
        ...jsonApiResponses(StringSchema),
        200: { contentType: 'image/png', description: 'Captured PNG frame', schema: Type.String({ format: 'binary' }) },
      },
    },
    {
      ...single,
      id: 'story-review.rerun',
      method: 'POST',
      path: '/reviews/{id}/rerun',
      description: 'Request another advisory review under live policy.',
      responses: jsonApiResponses(
        Type.Object({
          status: StringSchema,
          reason: Type.Optional(StringSchema),
          reviewId: Type.Optional(StringSchema),
        }),
      ),
    },
    {
      ...single,
      id: 'story-review.requests',
      method: 'POST',
      path: '/reviews/{id}/requests',
      description: 'Request fixes or propose a style rule once per request ID.',
      body: { required: true, contentType: 'application/json', schema: RequestBody },
      responses: jsonApiResponses(
        Type.Object({
          revision: count,
          request: Type.Object({ ...StoryRequest.properties, requestedAt: count, delivery: StringSchema }),
        }),
      ),
    },
    {
      ...single,
      id: 'story-review.dispositions',
      method: 'POST',
      path: '/reviews/{id}/dispositions',
      description: 'Confirm or reopen a finding at the observed revision.',
      body: { required: true, contentType: 'application/json', schema: DispositionBody },
      responses: jsonApiResponses(Type.Object({ revision: count, status: StringSchema })),
    },
    {
      id: 'style-system-preview.catalog',
      scope: 'session',
      basePath: 'style-system-preview',
      path: '/catalog',
      method: 'POST',
      authentication: 'owner',
      description: 'Discover style-system configurations and story metadata without rendering workspace components.',
      body: {
        required: true,
        contentType: 'application/json',
        schema: Type.Object({ refresh: Type.Optional(Type.Boolean()) }, { additionalProperties: false }),
      },
      responses: jsonApiResponses(
        Type.Object({
          projects: Type.Array(
            Type.Object({
              appPath: StringSchema,
              configPath: StringSchema,
              preset: Type.Optional(StringSchema),
              bundler: Type.Optional(StringSchema),
              settings: Type.Record(Type.String(), Type.Unknown()),
              provenance: Type.Object({
                presets: Type.Array(StringSchema),
                projectConfigPath: Type.Optional(StringSchema),
              }),
              error: Type.Optional(StringSchema),
            }),
          ),
          components: Type.Array(
            Type.Object({
              storyPath: StringSchema,
              title: StringSchema,
              tags: Type.Array(StringSchema),
              exports: Type.Array(Type.Object({ exportName: StringSchema, label: Type.Optional(StringSchema) })),
              projectPath: Type.Optional(StringSchema),
              shared: Type.Boolean(),
            }),
          ),
          workspace: Type.Optional(
            Type.Object({
              configPath: StringSchema,
              settings: Type.Record(Type.String(), Type.Unknown()),
              sharedComponentTags: Type.Array(StringSchema),
            }),
          ),
          diagnostics: Type.Array(Type.Object({ path: StringSchema, message: StringSchema })),
          truncated: Type.Boolean(),
        }),
      ),
    },
    {
      id: 'style-system-preview.metadata',
      scope: 'session',
      basePath: 'style-system-preview',
      path: '/metadata',
      method: 'POST',
      authentication: 'owner',
      description: 'Read exact story exports and resolve its project without executing workspace source.',
      body: {
        required: true,
        contentType: 'application/json',
        schema: Type.Object({
          storyPath: StringSchema,
          appPath: Type.Optional(StringSchema),
        }),
      },
      responses: jsonApiResponses(
        Type.Object({
          storyPath: StringSchema,
          appPath: StringSchema,
          projectResolution: Type.Union([
            Type.Literal('explicit'),
            Type.Literal('config'),
            Type.Literal('package'),
            Type.Literal('workspace'),
          ]),
          exports: Type.Array(Type.Object({ exportName: StringSchema, label: Type.Optional(StringSchema) })),
        }),
      ),
    },
    {
      id: 'style-system-preview.build',
      scope: 'session',
      basePath: 'style-system-preview',
      path: '/build',
      method: 'POST',
      authentication: 'owner',
      description: 'Build an isolated HTML preview for one exact story export.',
      body: {
        required: true,
        contentType: 'application/json',
        schema: Type.Object({
          appPath: StringSchema,
          storyPath: StringSchema,
          storyExport: StringSchema,
          theme: Type.Optional(StringSchema),
        }),
      },
      responses: jsonApiResponses(
        Type.Object({
          handle: StringSchema,
          html: StringSchema,
          storyPath: StringSchema,
          storyExport: StringSchema,
          sourceSha256: StringSchema,
        }),
      ),
    },
    {
      id: 'style-system-preview.image',
      scope: 'session',
      basePath: 'style-system-preview',
      path: '/image',
      method: 'POST',
      authentication: 'owner',
      description: 'Render a fresh source-backed PNG for one exact story export.',
      body: {
        required: true,
        contentType: 'application/json',
        schema: Type.Object({
          appPath: StringSchema,
          storyPath: StringSchema,
          storyExport: StringSchema,
          theme: Type.Optional(StringSchema),
        }),
      },
      responses: jsonApiResponses(
        Type.Object({
          data: StringSchema,
          mimeType: Type.Literal('image/png'),
          storyPath: StringSchema,
          storyExport: StringSchema,
          sourceSha256: StringSchema,
        }),
      ),
    },
    {
      id: 'style-system-preview.dispose',
      scope: 'session',
      basePath: 'style-system-preview',
      path: '/artifact',
      method: 'DELETE',
      authentication: 'owner',
      description: 'Dispose one session-owned story preview artifact.',
      body: {
        required: true,
        contentType: 'application/json',
        schema: Type.Object({ handle: StringSchema }),
      },
      responses: jsonApiResponses(Type.Object({ disposed: Type.Boolean() })),
    },
    {
      id: 'style-system-preview.promoteRender',
      scope: 'session',
      basePath: 'style-system-preview',
      path: '/render/promote',
      method: 'POST',
      authentication: 'owner',
      description: 'Copy one owning-session capture to persistent artifacts for Author.',
      body: {
        required: true,
        contentType: 'application/json',
        schema: Type.Object({ id: StringSchema }, { additionalProperties: false }),
      },
      responses: jsonApiResponses(Type.Object({ sessionId: StringSchema, path: StringSchema })),
    },
    {
      id: 'style-system-preview.renders',
      scope: 'session',
      basePath: 'style-system-preview',
      path: '/renders',
      method: 'GET',
      authentication: 'owner',
      description: 'List saved story screenshots in the owning session, newest first.',
      responses: jsonApiResponses(
        Type.Object({
          sessionId: StringSchema,
          items: Type.Array(RenderImageMetadataSchema),
          nextCursor: Type.Union([StringSchema, Type.Null()]),
        }),
      ),
    },
    {
      id: 'style-system-preview.render',
      scope: 'session',
      basePath: 'style-system-preview',
      path: '/render',
      method: 'GET',
      authentication: 'owner',
      description: 'Read one saved PNG screenshot without rebuilding its story.',
      responses: jsonApiResponses(
        Type.Object({
          ...RenderImageMetadataSchema.properties,
          sessionId: StringSchema,
          offset: Type.Optional(Type.Integer({ minimum: 0 })),
          sourceSha256: Type.Optional(StringSchema),
          data: StringSchema,
          mimeType: Type.Literal('image/png'),
        }),
      ),
    },
  ],
});
export default apiContracts;
