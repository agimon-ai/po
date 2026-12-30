import { ApiErrorSchema, ApiOkSchema, defineApiContract, jsonApiResponses } from '@agimon-ai/po-core/apiContracts';
import { Type } from 'typebox';

const S = Type.String();
const N = Type.Number();
const B = Type.Boolean();
const O = Type.Optional;
const literals = <T extends string>(values: T[]) => Type.Union(values.map((value) => Type.Literal(value)));
const Dimension = literals(['session', 'agent', 'model', 'provider']);
const Period = literals(['day', 'week', 'month', 'all']);
const Unavailable = Type.Object({
  unavailable: literals([
    'no-sink',
    'no-data',
    'no-api',
    'query-error',
    'unsupported-scope',
    'unsupported',
    'unsupported-dimension',
  ]),
  detail: S,
  storeId: O(S),
  dimensions: O(Type.Array(Dimension)),
});
const Tokens = { totalTokens: N, inputTokens: N, outputTokens: N };
export const MetricsResponseSchema = Type.Union([
  Unavailable,
  Type.Object({
    generatedAt: S,
    startTime: O(S),
    endTime: O(S),
    dimension: Dimension,
    period: Period,
    bucketUnit: S,
    focus: O(S),
    transport: O(literals(['http', 'worker'])),
    source: O(literals(['log-sink', 'host-store'])),
    storeId: O(S),
    dimensions: O(Type.Array(Dimension)),
    issuesAvailable: O(B),
    pagination: O(
      Type.Object({
        groupsHasMore: O(B),
        toolsHasMore: O(B),
        timelineHasMore: O(B),
      }),
    ),
    totals: Type.Object({
      usageEventCount: O(N),
      totalRecords: O(N),
      ...Tokens,
      cachedTokens: O(N),
      reasoningTokens: O(N),
      groupCount: N,
      failedGroups: N,
      issueCount: N,
    }),
    timeline: Type.Array(Type.Object({ label: S, ...Tokens })),
    groups: Type.Array(Type.Object({ key: S, ...Tokens, issueCount: N, failed: B })),
    tools: Type.Array(Type.Object({ name: S, calls: N, p90TotalTokens: N })),
  }),
]);
const Nullable = Type.Union([S, Type.Null()]);
export const IssuesResponseSchema = Type.Union([
  Unavailable,
  Type.Object({
    totalIssues: N,
    uniqueIncidents: N,
    byCategory: Type.Record(S, N),
    byTool: Type.Record(S, N),
    byErrorType: Type.Record(S, N),
    samples: Type.Array(
      Type.Object({
        fingerprint: S,
        occurrenceCount: N,
        category: S,
        timestamp: S,
        level: S,
        message: S,
        detail: S,
        tool: Nullable,
        errorType: Nullable,
        agentName: Nullable,
        model: Nullable,
        statusCode: Nullable,
      }),
    ),
    scanned: O(N),
    matchingLogs: O(N),
    truncated: O(B),
    coveragePercent: O(N),
  }),
]);
export const HostUsageResponseSchema = Type.Object({
  rows: Type.Array(
    Type.Object({
      key: S,
      label: S,
      used: N,
      limit: O(N),
      unit: literals(['seconds', 'bytes']),
      detail: S,
    }),
  ),
});
export const apiContracts = defineApiContract({
  version: 1,
  sockets: [],
  dynamic: [],
  http: [
    {
      id: 'log.metrics',
      scope: 'host',
      basePath: 'log',
      path: '/metrics',
      method: 'GET',
      authentication: 'owner',
      description: 'Read usage metrics from the configured log sink or host store.',
      parameters: [
        { name: 'dimension', in: 'query', required: false, schema: Dimension },
        { name: 'period', in: 'query', required: false, schema: Period },
        { name: 'focus', in: 'query', required: false, schema: S },
      ],
      responses: jsonApiResponses(MetricsResponseSchema),
    },
    {
      id: 'log.issues',
      scope: 'host',
      basePath: 'log',
      path: '/issues',
      method: 'GET',
      authentication: 'owner',
      description: 'Read log issue details.',
      parameters: [
        { name: 'focus', in: 'query', required: false, schema: S },
        { name: 'startTime', in: 'query', required: false, schema: S },
        { name: 'endTime', in: 'query', required: false, schema: S },
      ],
      responses: jsonApiResponses(IssuesResponseSchema),
    },
    {
      id: 'log.usage',
      scope: 'host',
      basePath: 'log',
      path: '/usage',
      method: 'GET',
      authentication: 'owner',
      description: 'Read host-metered account resource usage.',
      responses: {
        ...jsonApiResponses(HostUsageResponseSchema),
        '502': { description: 'Host usage read failed', schema: ApiErrorSchema },
      },
    },
    ...(['host', 'workspace'] as const).map((scope) => ({
      id: 'log.ingestLogs',
      scope,
      basePath: 'log',
      path: '/v1/logs',
      method: 'POST' as const,
      authentication: 'owner' as const,
      description: 'Forward OTLP/JSON log records from a client to the configured log sink.',
      body: {
        required: true,
        contentType: 'application/json',
        schema: Type.Object({ resourceLogs: Type.Array(Type.Unknown()) }),
      },
      responses: {
        ...jsonApiResponses(ApiOkSchema),
        '413': { description: 'Log batch is too large', schema: ApiErrorSchema },
      },
    })),
  ],
});
export default apiContracts;
