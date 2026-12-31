import { RecordFromPattern, StringKey, Type } from 'typebox';

import type { PoHttpContract } from './apiContracts';
import {
  ApiErrorSchema,
  ApiOkSchema,
  Flag,
  Json,
  NativeCompositionSchema,
  NumberValue,
  Optional,
  ProfileOrganizationSchema,
  SavedSession,
  SessionRecoveryCheckResponseSchema,
  SessionRecoveryApplySchema,
  SessionRoleBodySchema,
  SessionSummarySchema,
  Strings,
  TemplateDecisionSchema,
  Text,
  WebCompositionSchema,
  WorkspaceCoordinationSchema,
  WorkspaceSchema,
  body,
  host,
  jsonApiResponses,
  query,
} from './httpApiSchemas';
import { PO_WIRE_HOST_SCOPE } from './pluginProtocol';

const historyParameters = [query('limit'), query('cursor'), query('q')];
const HistoryPage = Type.Object({ sessions: Type.Array(SavedSession), nextCursor: Optional(Text) });
const Principal = Type.Object({ issuer: Text, subject: Text });
const ProviderGrant = Type.Object({
  tag: Type.Literal('po/grant/v1'),
  signature: Text,
  payload: Type.Object({
    issuer: Text,
    subject: Text,
    grantId: Text,
    deviceKeyId: Text,
    networkId: Text,
    workspaceId: Text,
    callingHostId: Text,
    targetHostId: Text,
    operations: Strings,
    constraints: RecordFromPattern(StringKey, Type.Union([Text, NumberValue, Flag, Type.Null()])),
    issuedAt: NumberValue,
    notBefore: NumberValue,
    expiresAt: NumberValue,
    redelegable: Type.Literal(false),
    revocationEpoch: Optional(NumberValue),
    orgIncarnation: Optional(NumberValue),
    orgRoleRevision: Optional(NumberValue),
    orgRevocationEpoch: Optional(NumberValue),
  }),
});
const ProviderConsent = Type.Object({
  workspaceId: Text,
  providerHostId: Text,
  packageName: Text,
  owner: Principal,
  grants: Type.Array(ProviderGrant, { minItems: 2, maxItems: 2 }),
  createdAt: NumberValue,
  expiresAt: NumberValue,
});
const ConsentCandidate = Type.Object({
  hostId: Text,
  packageName: Text,
  version: Text,
  operations: Strings,
  manifestExpiresAt: NumberValue,
});
const ConsentWorkspaceParameter = { name: 'workspaceId', in: 'path' as const, required: true, schema: Text };
const Binary = Type.String({ contentEncoding: 'binary' });
export const headlessHttpContracts: PoHttpContract[] = [
  host(
    'health',
    '/api/health',
    'GET',
    Type.Object({
      ok: Type.Literal(true),
      role: Type.Literal('hub'),
      protocol: Type.Literal(1),
      sessions: NumberValue,
    }),
    { authentication: 'none' },
  ),
  host('telemetry.browser', '/api/telemetry/browser', 'POST', ApiOkSchema, {
    body: body(
      Type.Object({
        v: Type.Literal(1),
        events: Type.Array(
          Type.Object({
            name: Type.String({ pattern: '^web\\.browser\\.[a-z_]{1,40}$' }),
            duration_ms: Optional(NumberValue),
            count: Optional(NumberValue),
            level: Optional(Type.Literal('warn')),
            attributes: Optional(
              Object.assign(
                RecordFromPattern('^[a-z_]{1,32}$', Type.Union([Type.String({ maxLength: 256 }), NumberValue])),
                { maxProperties: 12 },
              ),
            ),
          }),
          { maxItems: 10 },
        ),
      }),
    ),
  }),
  host(
    'compositions',
    '/api/compositions',
    'GET',
    Type.Object({
      network: Optional(Type.Object({ hostId: Text, networkId: Text, enrollmentGeneration: Optional(NumberValue) })),
      /** The computer's own name, which phones show instead of a tunnel address. */
      displayName: Optional(Text),
      host: Optional(WebCompositionSchema),
      nativeHost: Optional(NativeCompositionSchema),
      publicKey: Optional(Text),
      shell: Optional(Type.Object({ publicKey: Text, revision: NumberValue })),
      template: Optional(TemplateDecisionSchema),
      /** Set for the owner while background sync holds a newer build than the one being served. */
      stagedUpdate: Optional(Flag),
      /** The phone app's `native.template` choice, resolved the same way. */
      nativeTemplate: Optional(TemplateDecisionSchema),
      workspaces: Type.Array(
        Type.Object({
          id: Text,
          root: Text,
          /** `null` for a sandboxed workspace: its plugins run in its sandbox, the host has none for it. */
          webComposition: Optional(Type.Union([WebCompositionSchema, Type.Null()])),
          nativeComposition: Optional(Type.Union([NativeCompositionSchema, Type.Null()])),
          providers: Optional(
            Type.Array(
              Type.Object({
                hostId: Text,
                packageName: Text,
                version: Text,
                operations: Type.Array(
                  Type.Object({
                    scope: Type.Union([
                      Type.Literal(PO_WIRE_HOST_SCOPE),
                      Type.Literal('workspace'),
                      Type.Literal('session'),
                    ]),
                    names: Strings,
                  }),
                ),
                provenance: Type.Union([Type.Literal('local'), Type.Literal('own'), Type.Literal('consented')]),
                status: Type.Union([Type.Literal('available'), Type.Literal('unavailable')]),
                reason: Optional(
                  Type.Union([
                    Type.Literal('manifest-missing'),
                    Type.Literal('manifest-expired'),
                    Type.Literal('roster-stale'),
                    Type.Literal('host-removed'),
                    Type.Literal('consent-expired'),
                  ]),
                ),
                expiresAt: Optional(NumberValue),
              }),
            ),
          ),
        }),
      ),
    }),
  ),
  host('stagedUpdate.apply', '/api/staged-update/apply', 'POST', ApiOkSchema, {
    description: 'Apply the build background sync staged and reload the live scopes.',
  }),
  host(
    'compositions.remote',
    '/api/compositions/remote',
    'GET',
    Type.Object({ workspace: WebCompositionSchema, session: WebCompositionSchema }),
    {
      parameters: [query('plugins', Text, true)],
      availability: 'Host has published a web build',
    },
  ),
  host('network.voters.propose', '/api/network/voters', 'POST', Json, {
    body: body(
      Type.Object({
        change: Type.Union([
          Type.Object({ network: Text, epoch: NumberValue, kind: Type.Literal('add'), added: Text, addedKey: Text }),
          Type.Object({ network: Text, epoch: NumberValue, kind: Type.Literal('evict'), removed: Text }),
        ]),
        authorization: Text,
      }),
    ),
  }),
  host(
    'network.consents.list',
    '/api/network/workspaces/{workspaceId}/consents',
    'GET',
    Type.Object({ consents: Type.Array(ProviderConsent), candidates: Type.Array(ConsentCandidate) }),
    { parameters: [ConsentWorkspaceParameter] },
  ),
  host('network.consents.approve', '/api/network/workspaces/{workspaceId}/consents', 'POST', ProviderConsent, {
    parameters: [ConsentWorkspaceParameter],
    body: body(
      Type.Object({
        providerHostId: Text,
        packageName: Text,
        grants: Type.Array(ProviderGrant, { minItems: 2, maxItems: 2 }),
      }),
    ),
    responses: jsonApiResponses(ProviderConsent, 201),
  }),
  host(
    'network.consents.revoke',
    '/api/network/workspaces/{workspaceId}/consents/{providerHostId}/{packageName}',
    'DELETE',
    Type.Null(),
    {
      parameters: [
        ConsentWorkspaceParameter,
        { name: 'providerHostId', in: 'path', required: true, schema: Text },
        { name: 'packageName', in: 'path', required: true, schema: Text },
      ],
      responses: { '204': { description: 'Provider consent revoked' } },
    },
  ),
  host('directories', '/api/directories', 'GET', Type.Object({ directories: Strings }), { parameters: [query('q')] }),
  host(
    'directories.children',
    '/api/directories/children',
    'GET',
    Type.Object({ path: Text, parent: Optional(Text), directories: Strings }),
    { parameters: [query('path')] },
  ),
  host(
    'directories.workspaces',
    '/api/directories/workspaces',
    'GET',
    Type.Object({
      root: Text,
      declarations: Type.Array(Type.Object({ name: Text, instructions: Optional(Text), workspaceId: Optional(Text) })),
    }),
    { parameters: [query('path')], availability: 'Host provides declaredWorkspaces' },
  ),
  host('directories.po', '/api/directories/po', 'GET', Type.Object({ directories: Strings })),
  host(
    'sessions.list',
    '/api/workspaces/{workspaceId}/sessions',
    'GET',
    Type.Object({ sessions: Type.Array(SessionSummarySchema) }),
  ),
  host('sessions.create', '/api/workspaces/{workspaceId}/sessions', 'POST', Type.Object({ sessionId: Text }), {
    body: body(Type.Object({ name: Optional(Text) })),
    responses: jsonApiResponses(Type.Object({ sessionId: Text }), 201),
  }),
  host(
    'sessions.createGeneral',
    '/api/sessions',
    'POST',
    Type.Object({ sessionId: Text, workspace: Optional(WorkspaceSchema), session: Optional(SessionSummarySchema) }),
    {
      body: body(Type.Object({ name: Optional(Text), cwd: Optional(Type.String({ minLength: 1 })) })),
      availability:
        'Host provides createGeneralSession when cwd is omitted; explicit cwd remains supported for compatibility',
      responses: jsonApiResponses(
        Type.Object({ sessionId: Text, workspace: Optional(WorkspaceSchema), session: Optional(SessionSummarySchema) }),
        201,
      ),
    },
  ),
  host(
    'coordinators.home',
    '/api/coordinators/home',
    'POST',
    Type.Object({ sessionId: Text, created: Type.Boolean() }),
    {
      body: body(
        Type.Object(
          {
            profile: Type.String({ minLength: 1 }),
            model: Optional(Type.String({ minLength: 1 })),
            name: Type.String({ minLength: 1 }),
          },
          { additionalProperties: false },
        ),
      ),
      availability: 'Host provides ensureHomeCoordinator; otherwise 501',
    },
  ),
  host('coordinators.add', '/api/coordinators', 'POST', Type.Object({ sessionId: Text, created: Type.Boolean() }), {
    body: body(
      Type.Object(
        {
          workspaceId: Optional(Type.String({ minLength: 1 })),
          profile: Optional(Type.String({ minLength: 1, pattern: '\\S' })),
        },
        { additionalProperties: false },
      ),
    ),
    responses: {
      ...jsonApiResponses(Type.Object({ sessionId: Text, created: Type.Boolean() })),
      '422': {
        description: 'Profile required or invalid operation',
        schema: Type.Union([Type.Object({ profileRequired: Type.Literal(true), error: Text }), ApiErrorSchema]),
      },
    },
    availability: 'Host provides addCoordinator; otherwise 501',
  }),
  host('sessions.get', '/api/workspaces/{workspaceId}/sessions/{sessionId}', 'GET', SessionSummarySchema),
  host('sessions.delete', '/api/workspaces/{workspaceId}/sessions/{sessionId}', 'DELETE', ApiOkSchema),
  host('sessions.history', '/api/workspaces/{workspaceId}/sessions/{sessionId}/history', 'GET', HistoryPage, {
    parameters: historyParameters,
    availability: 'Host provides sessionHistory',
  }),
  host('sessions.restart', '/api/workspaces/{workspaceId}/sessions/{sessionId}/restart', 'POST', ApiOkSchema, {
    availability: 'Host provides restartSession',
  }),
  host('sessions.move', '/api/workspaces/{workspaceId}/sessions/{sessionId}/move', 'POST', ApiOkSchema, {
    body: body(
      Type.Object({ workspaceId: Type.String({ minLength: 1, pattern: '\\S' }) }, { additionalProperties: false }),
    ),
    availability: 'Host provides moveSession; otherwise 501',
    responses: {
      ...jsonApiResponses(ApiOkSchema),
      '501': { description: 'Host does not support session moves', schema: ApiErrorSchema },
    },
  }),
  host('sessions.role', '/api/workspaces/{workspaceId}/sessions/{sessionId}/role', 'POST', ApiOkSchema, {
    body: body(SessionRoleBodySchema),
    availability: 'Host provides setSessionRole',
  }),
  host('sessions.revive', '/api/workspaces/{workspaceId}/sessions/{sessionId}/revive', 'POST', ApiOkSchema, {
    body: {
      ...body(Type.Object({ automatic: Optional(Type.Literal(true)) }, { additionalProperties: false })),
      required: false,
    },
    availability: 'Host provides reviveSession',
  }),
  host(
    'sessions.recoveryCheck',
    '/api/workspaces/{workspaceId}/sessions/{sessionId}/recovery',
    'GET',
    SessionRecoveryCheckResponseSchema,
    { availability: 'Host provides reviveSession recovery; otherwise 404' },
  ),
  host('sessions.recovery', '/api/workspaces/{workspaceId}/sessions/{sessionId}/recovery', 'POST', ApiOkSchema, {
    body: body(SessionRecoveryApplySchema),
    availability: 'Host provides reviveSession recovery; otherwise 404',
  }),
  host(
    'sessions.resume',
    '/api/workspaces/{workspaceId}/sessions/{sessionId}/resume',
    'POST',
    Type.Object({ sessionId: Text }),
    {
      availability: 'Host provides resumeSession',
      body: body(Type.Object({ targetSessionId: Type.String({ pattern: '^[A-Za-z0-9_-]+$' }) })),
    },
  ),
  host('sessions.file', '/api/workspaces/{workspaceId}/sessions/{sessionId}/file', 'GET', Binary, {
    parameters: [query('path', Text, true)],
    responses: {
      ...jsonApiResponses(Binary),
      '200': { description: 'File bytes, MIME type follows the file extension', contentType: '*/*', schema: Binary },
    },
  }),
  host('workspaces.list', '/api/workspaces', 'GET', Type.Object({ workspaces: Type.Array(WorkspaceSchema) })),
  host(
    'sandboxes.list',
    '/api/sandboxes',
    'GET',
    Type.Object({
      providers: Type.Array(
        Type.Object({
          id: Text,
          label: Optional(Text),
          priority: Optional(NumberValue),
          available: Flag,
          pending: Optional(Flag),
          reason: Optional(Text),
        }),
      ),
      defaultId: Optional(Text),
    }),
    { availability: 'Host provides listSandboxes' },
  ),
  host('workspaces.coordination', '/api/workspace-coordination', 'GET', WorkspaceCoordinationSchema, {
    availability: 'Host provides workspaceCoordination',
    responses: {
      ...jsonApiResponses(WorkspaceCoordinationSchema),
      '501': { description: 'Host does not support repository reporting', schema: ApiErrorSchema },
    },
  }),
  host('profiles.organization', '/api/profile-organization', 'GET', ProfileOrganizationSchema, {
    availability: 'Host provides workspaceCoordination',
    parameters: [
      query('name', Text, true),
      query('origin', Type.Union([Type.Literal('personal'), Type.Literal('repository'), Type.Literal('plugin')]), true),
      query('sourceId', Text, true),
      query('workspace', Text, false),
    ],
    responses: {
      ...jsonApiResponses(ProfileOrganizationSchema),
      '501': { description: 'Host does not support organization projection', schema: ApiErrorSchema },
    },
  }),
  host('workspaces.admit', '/api/workspaces', 'POST', Type.Object({ workspace: WorkspaceSchema }), {
    body: body(
      Type.Object({
        root: Optional(Text),
        name: Optional(Text),
        declaration: Optional(Text),
        instructions: Optional(Text),
      }),
    ),
    responses: jsonApiResponses(Type.Object({ workspace: WorkspaceSchema }), 201),
  }),
  host('workspaces.get', '/api/workspaces/{workspaceId}', 'GET', Type.Object({ workspace: WorkspaceSchema })),
  host('workspaces.history', '/api/workspaces/{workspaceId}/history', 'GET', HistoryPage, {
    parameters: historyParameters,
    availability: 'Host provides workspaceHistory',
  }),
  host('workspaces.resume', '/api/workspaces/{workspaceId}/resume', 'POST', Type.Object({ sessionId: Text }), {
    availability: 'Host provides resumeWorkspaceSession',
    body: body(Type.Object({ targetSessionId: Type.String({ pattern: '^[A-Za-z0-9_-]+$' }) })),
  }),
  host(
    'workspaces.removed',
    '/api/workspaces/{workspaceId}/removed',
    'GET',
    Type.Object({
      sessions: Type.Array(Type.Intersect([SavedSession, Type.Object({ removedAt: Text, purgeAt: Text })])),
      nextCursor: Optional(Text),
    }),
    { parameters: historyParameters, availability: 'Host provides removedSessions' },
  ),
  host('workspaces.restoreRemoved', '/api/workspaces/{workspaceId}/removed/{sessionId}/restore', 'POST', ApiOkSchema, {
    availability: 'Host provides restoreRemovedSession',
  }),
  host('workspaces.setSandbox', '/api/workspaces/{workspaceId}', 'PATCH', Type.Object({ workspace: WorkspaceSchema }), {
    availability:
      'Host provides setWorkspaceSandbox, setWorkspaceInstructions, setWorkspaceCoordination, setWorkspaceDecisionBoundary or setWorkspaceDelegationAuthority',
    parameters: [
      {
        name: 'If-Match',
        in: 'header',
        required: false,
        schema: Type.String({
          description:
            'Required for coordination, decisionBoundary, and delegationAuthorityWorkspaceId writes; use the quoted reviewToken unchanged.',
        }),
      },
    ],
    responses: {
      ...jsonApiResponses(Type.Object({ workspace: WorkspaceSchema })),
      '412': { description: 'Review token no longer matches', schema: ApiErrorSchema },
      '428': { description: 'Review token required', schema: ApiErrorSchema },
    },
    body: body(
      Type.Union([
        Type.Object({ sandbox: Type.Union([Text, Type.Null()]) }, { additionalProperties: false }),
        Type.Object({ instructions: Text }, { additionalProperties: false }),
        Type.Object(
          {
            coordination: Type.Union([
              Type.Object({ members: Type.Array(Text, { minItems: 1 }) }, { additionalProperties: false }),
              Type.Null(),
            ]),
          },
          { additionalProperties: false },
        ),
        Type.Object(
          {
            decisionBoundary: Type.Union([Type.String({ maxLength: 2000 }), Type.Null()]),
          },
          { additionalProperties: false },
        ),
        Type.Object(
          {
            delegationAuthorityWorkspaceId: Type.Union([Text, Type.Null()]),
          },
          { additionalProperties: false },
        ),
      ]),
    ),
  }),
  host('workspaces.remove', '/api/workspaces/{workspaceId}', 'DELETE', ApiOkSchema),
];
