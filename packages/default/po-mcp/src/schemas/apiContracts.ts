import { defineApiContract, jsonApiResponses } from '@agimon-ai/po-core/apiContracts';
import { McpServerSnapshotSchema } from '@agimon-ai/po-core/mcpStatus';
import { Type } from 'typebox';

import { SESSION_AUTH_STATES } from '../types/webMcp';

const S = Type.String();
const N = Type.Number();
const B = Type.Boolean();
const O = Type.Optional;
const literals = <T extends string>(values: T[]) => Type.Union(values.map((value) => Type.Literal(value)));
const RepositoryId = Type.String({
  pattern: '^(?:[a-f0-9]{32}|repo-[A-Za-z0-9_-]{24}|[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})$',
});
const EnvironmentId = Type.String({ minLength: 1, maxLength: 256 });
const Grant = Type.Object({
  issuer: O(S),
  environmentId: EnvironmentId,
  holderId: S,
  holder: literals(['account', 'device']),
  revision: N,
  generation: N,
  verifiedIdentity: O(Type.Object({ issuer: S, subject: S })),
});
const PluginId = Type.String({ pattern: '^[a-f0-9]{64}$' });
/** A workspace write target. Never a path: the hub resolves the plugin id against the repository's live plugins. */
export const McpServerTargetSchema = Type.Union([
  Type.Object({ kind: Type.Literal('repository') }, { additionalProperties: false }),
  Type.Object({ kind: Type.Literal('plugin'), pluginId: PluginId }, { additionalProperties: false }),
]);
const RepositoryQuery = [{ name: 'repositoryId', in: 'query' as const, required: true, schema: RepositoryId }];
export const McpCatalogSchema = Type.Object({
  repositoryId: S,
  sync: Type.Object({ fresh: B, reasons: Type.Array(S) }),
  servers: Type.Array(
    Type.Object({
      name: S,
      pluginOwner: McpServerSnapshotSchema.properties.pluginOwner,
      state: literals(['not-connected', 'connecting', 'connected', 'degraded', 'needs-auth', 'failed', 'closed']),
      source: literals(['cached', 'live', 'configured']),
      credentialPresent: B,
      signIn: O(Type.Object({ environmentId: EnvironmentId, grant: Grant, fallback: O(Grant), confirmation: O(S) })),
      tools: Type.Array(Type.Object({ name: S, piName: S, description: O(S) })),
      error: O(S),
    }),
  ),
  droppedServers: Type.Array(S),
  diagnostics: Type.Array(S),
  targets: O(
    Type.Array(
      Type.Union([
        Type.Object({ kind: Type.Literal('repository') }),
        Type.Object({ kind: Type.Literal('plugin'), pluginId: PluginId, pluginName: S }),
      ]),
    ),
  ),
});
export const McpAuthorizationSchema = Type.Object({
  environmentId: O(EnvironmentId),
  id: S,
  repositoryId: S,
  serverName: S,
  status: literals(['starting', 'waiting', 'completed', 'failed', 'cancelled', 'expired']),
  authorizationUrl: O(S),
  error: O(S),
  expiresAt: N,
});
export const McpSessionToolSchema = Type.Object({
  server: S,
  tool: S,
  description: O(S),
  inputSchema: Type.Record(S, Type.Unknown()),
  tokens: N,
});
const StringPairs = Type.Record(S, S);
export const McpServerEntrySchema = Type.Union([
  Type.Object({ type: Type.Literal('http'), url: Type.String({ maxLength: 2048 }), headers: O(StringPairs) }),
  Type.Object({ command: Type.String({ minLength: 1, maxLength: 1024 }), args: Type.Array(S), env: O(StringPairs) }),
]);
export const McpAddServerSchema = Type.Object({
  environmentId: O(EnvironmentId),
  scope: literals(['repository', 'host']),
  repositoryId: O(RepositoryId),
  target: O(McpServerTargetSchema),
  name: Type.String({ pattern: '^[A-Za-z0-9_-]{1,64}$' }),
  entry: McpServerEntrySchema,
  trusted: O(B),
  secretFields: O(Type.Array(Type.String({ minLength: 1, maxLength: 128 }), { maxItems: 64 })),
});
const SecretName = Type.String({ pattern: '^[A-Za-z0-9._-]{1,64}$' });
export const McpSupplySecretSchema = Type.Object({
  server: Type.String({ minLength: 1, maxLength: 160 }),
  name: SecretName,
  value: Type.String({ minLength: 1, maxLength: 4096 }),
});
export const McpSupplySecretResultSchema = Type.Object({ server: S, name: SecretName });
export const McpHostServersSchema = Type.Object({
  servers: Type.Array(Type.Object({ name: S, kind: literals(['remote', 'local']), target: S })),
});
const SessionToolQuery = [
  { name: 'server', in: 'query' as const, required: true, schema: Type.String({ minLength: 1, maxLength: 160 }) },
  { name: 'tool', in: 'query' as const, required: true, schema: Type.String({ minLength: 1, maxLength: 256 }) },
];
type HttpContract = Parameters<typeof defineApiContract>[0]['http'][number];
export const apiContracts = defineApiContract({
  version: 1,
  sockets: [],
  dynamic: [],
  http: [
    {
      id: 'mcp.session.servers',
      scope: 'session',
      basePath: 'mcp-session',
      path: '/servers',
      method: 'GET',
      authentication: 'owner',
      description: 'List session MCP servers without opening connections or reading tool schemas.',
      responses: jsonApiResponses(
        Type.Object({
          enabled: O(B),
          environmentId: O(EnvironmentId),
          environmentLabel: O(S),
          servers: Type.Array(
            Type.Object({
              name: S,
              state: literals([...SESSION_AUTH_STATES]),
              oauthEligible: O(B),
              tools: O(Type.Array(Type.Object({ name: S, piName: O(S), tokens: O(N) }))),
            }),
          ),
        }),
      ),
    },
    {
      id: 'mcp.session.sign-in',
      scope: 'session',
      basePath: 'mcp-session',
      path: '/sign-in',
      method: 'GET',
      authentication: 'owner',
      description: 'Preview the MCP sign-in for the current session environment.',
      parameters: SessionToolQuery.slice(0, 1),
      responses: jsonApiResponses(
        Type.Object({
          environmentId: EnvironmentId,
          grant: O(Grant),
          fallback: O(Grant),
          confirmation: O(S),
          uncertainty: O(literals(['refresh', 'run'])),
        }),
      ),
    },
    {
      id: 'mcp.session.sign-in.remove',
      scope: 'session',
      basePath: 'mcp-session',
      method: 'POST',
      path: '/sign-in/remove',
      authentication: 'owner',
      description: 'Remove only the exact reviewed session sign-in, without revoking access at the provider.',
      body: {
        required: true,
        contentType: 'application/json',
        schema: Type.Object({
          server: Type.String({ minLength: 1, maxLength: 160 }),
          confirmation: Type.String({ pattern: '^[a-f0-9]{64}$' }),
        }),
      },
      responses: jsonApiResponses(Type.Object({ removed: Type.Literal(true) })),
    },
    {
      id: 'mcp.session.tool',
      scope: 'session',
      basePath: 'mcp-session',
      path: '/tool',
      method: 'GET',
      authentication: 'owner',
      description: 'Read one tool the session reaches through mcp_use: its description, schema, and token cost.',
      parameters: SessionToolQuery,
      responses: jsonApiResponses(McpSessionToolSchema),
    },
    {
      id: 'mcp.session.secret',
      scope: 'session',
      basePath: 'mcp-session',
      path: '/secrets',
      method: 'POST',
      authentication: 'owner',
      description: 'Store a ${vault:NAME} secret this session reported missing, then reconnect its server.',
      body: { required: true, contentType: 'application/json', schema: McpSupplySecretSchema },
      responses: jsonApiResponses(McpSupplySecretResultSchema),
    },
    {
      id: 'mcp.repository.secret',
      scope: 'workspace',
      basePath: 'mcp',
      path: '/repository/secrets',
      method: 'POST',
      authentication: 'owner',
      description: 'Store a requested key for the current server, checking the expected plugin owner when supplied.',
      body: {
        required: true,
        contentType: 'application/json',
        schema: Type.Object({
          repositoryId: RepositoryId,
          environmentId: O(EnvironmentId),
          serverName: McpSupplySecretSchema.properties.server,
          name: SecretName,
          value: McpSupplySecretSchema.properties.value,
          expectedPluginOwner: McpServerSnapshotSchema.properties.pluginOwner,
        }),
      },
      responses: jsonApiResponses(McpSupplySecretResultSchema),
    },
    ...(['host', 'workspace'] as const).flatMap((scope): HttpContract[] => [
      {
        id: 'mcp.catalog',
        scope,
        basePath: 'mcp',
        path: '/repository',
        method: 'GET',
        authentication: 'owner',
        description: 'Read the synced MCP repository catalog.',
        parameters: [
          ...RepositoryQuery,
          { name: 'environmentId', in: 'query', required: false, schema: EnvironmentId },
        ],
        responses: jsonApiResponses(McpCatalogSchema),
      },
      {
        id: 'mcp.discover',
        scope,
        basePath: 'mcp',
        path: '/repository/discover',
        method: 'POST',
        authentication: 'owner',
        description: 'Discover repository MCP servers.',
        body: {
          required: true,
          contentType: 'application/json',
          schema: Type.Object({
            repositoryId: RepositoryId,
            environmentId: O(EnvironmentId),
            serverName: O(Type.String({ minLength: 1, maxLength: 160 })),
            expectedPluginOwner: McpServerSnapshotSchema.properties.pluginOwner,
          }),
        },
        responses: jsonApiResponses(McpCatalogSchema),
      },
      {
        id: 'mcp.signIn.remove',
        scope,
        basePath: 'mcp',
        path: '/repository/sign-in',
        method: 'DELETE',
        authentication: 'owner',
        description: 'Remove the reviewed sign-in only, without deleting configuration or revoking provider access.',
        body: {
          required: true,
          contentType: 'application/json',
          schema: Type.Object({
            repositoryId: RepositoryId,
            environmentId: EnvironmentId,
            serverName: S,
            confirmation: Type.String({ pattern: '^[a-f0-9]{64}$' }),
          }),
        },
        responses: jsonApiResponses(Type.Object({ removed: B, configurationPreserved: B, providerRevoked: B })),
      },
      {
        id: 'mcp.authorize',
        scope,
        basePath: 'mcp',
        path: '/repository/authorize',
        method: 'POST',
        authentication: 'owner',
        description: 'Start MCP authorization.',
        body: {
          required: true,
          contentType: 'application/json',
          schema: Type.Object({
            repositoryId: RepositoryId,
            environmentId: O(EnvironmentId),
            expectedPluginOwner: McpServerSnapshotSchema.properties.pluginOwner,
            serverName: Type.String({ minLength: 1, maxLength: 160 }),
          }),
        },
        responses: jsonApiResponses(McpAuthorizationSchema, 202),
      },
      {
        id: 'mcp.server.add',
        scope,
        basePath: 'mcp',
        path: '/servers',
        method: 'POST',
        authentication: 'owner',
        description:
          "Add one MCP server to the repository's .mcp.json, one of its writable plugins' .mcp.json, or the person's own config.",
        body: { required: true, contentType: 'application/json', schema: McpAddServerSchema },
        responses: jsonApiResponses(Type.Object({ scope: literals(['repository', 'host']), name: S }), 201),
      },
      {
        id: 'mcp.servers.host',
        scope,
        basePath: 'mcp',
        path: '/servers/host',
        method: 'GET',
        authentication: 'owner',
        description: "List the servers in the person's own MCP config, without headers or environment.",
        responses: jsonApiResponses(McpHostServersSchema),
      },
      ...(['GET', 'DELETE'] as const).map((method) => ({
        id: `mcp.authorization.${method}`,
        scope,
        basePath: 'mcp',
        path: '/repository/authorize/{flowId}',
        method,
        authentication: 'owner' as const,
        description: method === 'GET' ? 'Read an authorization flow.' : 'Cancel an authorization flow.',
        parameters: RepositoryQuery,
        responses: jsonApiResponses(McpAuthorizationSchema),
      })),
    ]),
  ],
});
