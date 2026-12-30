import { Type } from 'typebox';

import { API_BASE_PATH, CURRENT_ROUTE, ITEM_ROUTE } from '../constants/contextApi';
import type { PoHttpContract } from './apiContracts';
import {
  ApiOkSchema,
  Flag,
  Json,
  NumberValue,
  Optional,
  Strings,
  Text,
  body,
  host,
  jsonApiResponses,
  query,
} from './httpApiSchemas';

export {
  ApiErrorSchema,
  ApiOkSchema,
  SessionRoleBodySchema,
  SessionRecoveryKindSchema,
  SessionRecoveryChangeSchema,
  SessionRecoveryRequestSchema,
  SessionRecoveryBlockerSchema,
  SessionRecoveryCheckResponseSchema,
  jsonApiResponses,
  WebCompositionSchema,
  NativeCompositionSchema,
  SessionSummarySchema,
  WorkspaceSchema,
  WorkspaceDecisionBoundaryAuthorSchema,
  type WorkspaceDecisionBoundaryAuthorApi,
  WorkspaceDelegationAuthorityStatusSchema,
  type WorkspaceDelegationAuthorityStatusApi,
  WorkspaceDelegationAuthoritySchema,
  type WorkspaceDelegationAuthorityApi,
  WorkspaceCoordinationSchema,
  type WorkspaceCoordination,
  WORKSPACE_COORDINATION_REVISION,
  ProfileOrganizationSchema,
  type ProfileOrganizationView,
} from './httpApiSchemas';
export { headlessHttpContracts } from './httpApiHeadlessContracts';

const AuthType = Type.Union([Type.Literal('api_key'), Type.Literal('oauth')]);
const Provider = Type.Object({
  id: Text,
  name: Text,
  methods: Type.Array(Type.Object({ type: AuthType, label: Text })),
  authenticated: Optional(Type.Object({ type: AuthType, source: Optional(Text) })),
});
const LoginEvent = Type.Union([
  Type.Object({
    type: Type.Literal('info'),
    message: Text,
    links: Optional(Type.Array(Type.Object({ url: Text, label: Optional(Text) }))),
  }),
  Type.Object({ type: Type.Literal('auth_url'), url: Text, instructions: Optional(Text) }),
  Type.Object({
    type: Type.Literal('device_code'),
    userCode: Text,
    verificationUri: Text,
    intervalSeconds: Optional(NumberValue),
    expiresInSeconds: Optional(NumberValue),
  }),
  Type.Object({ type: Type.Literal('progress'), message: Text }),
]);
export const LoginFlowSchema = Type.Object({
  id: Text,
  providerId: Text,
  providerName: Text,
  type: AuthType,
  status: Type.Union([
    Type.Literal('running'),
    Type.Literal('succeeded'),
    Type.Literal('failed'),
    Type.Literal('cancelled'),
  ]),
  events: Type.Array(LoginEvent),
  prompt: Optional(
    Type.Object({
      id: Text,
      type: Type.Union([
        Type.Literal('text'),
        Type.Literal('secret'),
        Type.Literal('select'),
        Type.Literal('manual_code'),
      ]),
      message: Text,
      placeholder: Optional(Text),
      options: Optional(Type.Array(Type.Object({ id: Text, label: Text, description: Optional(Text) }))),
    }),
  ),
  remote: Optional(Flag),
  error: Optional(Text),
});
const Flow = Type.Object({ flow: LoginFlowSchema });
export const machineHttpContracts: PoHttpContract[] = [
  host('providers.list', '/providers', 'GET', Type.Object({ providers: Type.Array(Provider) })),
  host(
    'models.list',
    '/models',
    'GET',
    Type.Object({ models: Type.Array(Type.Object({ value: Text, label: Text, group: Text })) }),
  ),
  host('providers.logout', '/providers/{providerId}', 'DELETE', ApiOkSchema),
  host('logins.create', '/logins', 'POST', Flow, {
    body: body(Type.Object({ providerId: Text, type: AuthType })),
    responses: jsonApiResponses(Flow, 201),
  }),
  host('logins.get', '/logins/{flowId}', 'GET', Flow),
  host('logins.cancel', '/logins/{flowId}', 'DELETE', Flow),
  host('logins.answer', '/logins/{flowId}/answer', 'POST', Flow, {
    body: body(Type.Object({ promptId: Text, value: Text })),
  }),
].map((route) => ({ ...route, basePath: 'po' }));
const Source = Type.Union([
  Type.Literal('extension'),
  Type.Literal('mcp'),
  Type.Literal('plugin'),
  Type.Literal('core'),
]);
const Detail = Type.Union([
  Type.Object({
    itemKind: Type.Literal('tool'),
    name: Text,
    owner: Text,
    source: Source,
    active: Flag,
    tokens: Type.Object({ schemaTokens: NumberValue, promptTokens: NumberValue, totalTokens: NumberValue }),
    description: Optional(Text),
    promptSnippet: Optional(Text),
    promptGuidelines: Optional(Strings),
    parameters: Optional(Json),
  }),
  Type.Object({
    itemKind: Type.Literal('skill'),
    name: Text,
    owner: Text,
    source: Source,
    active: Type.Literal(true),
    tokens: NumberValue,
    description: Text,
    filePath: Optional(Text),
    modelInvocable: Flag,
  }),
  Type.Object({
    itemKind: Type.Literal('prompt'),
    name: Type.Literal('system'),
    tokens: NumberValue,
    stage: Type.Union([Type.Literal('base'), Type.Literal('effective')]),
    text: Text,
  }),
]);
const ContextProjection = Type.Object({
  version: Type.Literal(1),
  revision: NumberValue,
  selection: Type.Object({ preset: Text, domains: Strings, profile: Optional(Text) }),
  groups: Type.Array(
    Type.Object({
      id: Text,
      label: Text,
      kind: Type.Union([
        Type.Literal('preset'),
        Type.Literal('mode'),
        Type.Literal('domain'),
        Type.Literal('shared'),
        Type.Literal('core'),
      ]),
      items: Type.Array(
        Type.Object({
          name: Text,
          itemKind: Type.Union([Type.Literal('tool'), Type.Literal('skill')]),
          source: Source,
          owner: Text,
          tokens: NumberValue,
          active: Flag,
        }),
      ),
      tokens: NumberValue,
      inactiveTokens: NumberValue,
    }),
  ),
  totalTokens: NumberValue,
  inactiveTokens: NumberValue,
  systemPrompt: Optional(
    Type.Object({
      tokens: NumberValue,
      stage: Type.Union([Type.Literal('base'), Type.Literal('effective')]),
    }),
  ),
  requestTokens: Optional(NumberValue),
  estimator: Type.Union([Type.Literal('gpt-tokenizer'), Type.Literal('estimate')]),
});
export const sessionHttpContracts: PoHttpContract[] = [
  {
    ...host('context.current', CURRENT_ROUTE, 'GET', ContextProjection),
    scope: 'session',
    basePath: API_BASE_PATH,
  },
  {
    ...host('context.item', ITEM_ROUTE, 'GET', Type.Object({ revision: NumberValue, item: Detail }), {
      parameters: [
        query('kind', Type.Union([Type.Literal('tool'), Type.Literal('skill'), Type.Literal('prompt')]), true),
        query('name', Text, true),
      ],
    }),
    scope: 'session',
    basePath: API_BASE_PATH,
  },
  {
    ...host('files.complete', '/', 'GET', Type.Object({ files: Strings }), {
      parameters: [query('q', Type.String({ maxLength: 256 }))],
    }),
    scope: 'session',
    basePath: 'files',
  },
];
