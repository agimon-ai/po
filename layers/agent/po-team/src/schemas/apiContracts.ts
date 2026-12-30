import { defineApiContract, jsonApiResponses } from '@agimon-ai/po-core/apiContracts';
import { Type } from 'typebox';

const S = Type.String();
const N = Type.Number();
const O = Type.Optional;
const literals = <T extends string>(values: T[]) => Type.Union(values.map((value) => Type.Literal(value)));
export const TeamCatalogSchema = Type.Object({
  cwd: S,
  models: Type.Array(S),
  warning: O(S),
  agents: Type.Array(
    Type.Object({
      name: S,
      source: literals(['project', 'user', 'plugin']),
      packageName: O(S),
      description: S,
      model: O(S),
      fallbackModels: Type.Array(S),
      tools: Type.Array(S),
      skills: Type.Array(S),
      extensions: Type.Array(S),
      defaultContext: literals(['fresh', 'fork']),
      filePath: S,
    }),
  ),
});
export const TeamRunsSchema = Type.Object({
  next: O(N),
  runs: Type.Array(
    Type.Object({
      runId: S,
      agent: S,
      identity: O(S),
      inline: O(Type.Boolean()),
      agentDescription: O(S),
      agentFilePath: O(S),
      state: literals(['queued', 'running', 'done', 'failed', 'stopped']),
      rawState: S,
      task: S,
      hasDetail: O(Type.Boolean()),
      promptWithheld: O(Type.Boolean()),
      taskRef: O(S),
      model: O(S),
      modelSource: O(S),
      thinking: O(S),
      canSteer: O(Type.Boolean()),
      cwd: S,
      startedAt: N,
      endedAt: O(N),
      lastUpdate: N,
      currentTool: O(S),
      toolCount: O(N),
      tokens: O(N),
      cost: O(N),
      summary: O(S),
      error: O(S),
      tail: Type.Array(S),
    }),
  ),
});
export const apiContracts = defineApiContract({
  version: 1,
  dynamic: [],
  http: [
    {
      id: 'team.history',
      scope: 'session',
      basePath: 'team',
      path: '/runs',
      method: 'GET',
      authentication: 'owner',
      description: 'Read a page of run previews or one full run from this session.',
      parameters: [
        { name: 'preview', in: 'query', required: false, schema: Type.Literal('1') },
        { name: 'runId', in: 'query', required: false, schema: S },
        { name: 'offset', in: 'query', required: false, schema: Type.Integer({ minimum: 0 }) },
      ],
      responses: jsonApiResponses(
        Type.Union([
          TeamRunsSchema,
          Type.Object(
            {
              childRunSummaries: Type.Array(
                Type.Object(
                  { runId: S, agent: O(S), state: O(literals(['completed', 'failed', 'stopped'])) },
                  { additionalProperties: false },
                ),
                { maxItems: 10 },
              ),
            },
            { additionalProperties: false },
          ),
        ]),
      ),
    },
    {
      id: 'team.catalog',
      scope: 'session',
      basePath: 'team',
      path: '/catalog',
      method: 'GET',
      authentication: 'owner',
      description: 'Discover the active session agent catalog.',
      responses: jsonApiResponses(TeamCatalogSchema),
    },
    {
      id: 'team.run',
      scope: 'session',
      basePath: 'team',
      path: '/run',
      method: 'POST',
      authentication: 'owner',
      description: 'Launch an agent in the selected headless session.',
      body: {
        required: true,
        contentType: 'application/json',
        schema: Type.Object({
          agent: Type.String({ minLength: 1 }),
          task: S,
          fork: Type.Boolean(),
          model: O(Type.String({ minLength: 1 })),
        }),
      },
      responses: jsonApiResponses(Type.Object({ runId: S }), 201),
    },
    {
      id: 'team.steer',
      scope: 'session',
      basePath: 'team',
      path: '/steer',
      method: 'POST',
      authentication: 'owner',
      description: 'Send guidance straight to one running agent, without a parent prompt.',
      body: {
        required: true,
        contentType: 'application/json',
        schema: Type.Object({
          runId: Type.String({ minLength: 1 }),
          message: Type.String({ minLength: 1 }),
          liveOnly: O(Type.Literal(true)),
          expectedRunId: O(S),
        }),
      },
      responses: jsonApiResponses(
        Type.Object({
          requestId: S,
          index: N,
          state: literals(['delivered', 'failed', 'pending', 'resumed']),
          message: S,
        }),
      ),
    },
    {
      id: 'team.stop',
      scope: 'session',
      basePath: 'team',
      path: '/stop',
      method: 'POST',
      authentication: 'owner',
      description: 'Ask the runtime to stop one running agent, without a parent prompt.',
      body: {
        required: true,
        contentType: 'application/json',
        schema: Type.Object({ runId: Type.String({ minLength: 1 }) }),
      },
      responses: jsonApiResponses(Type.Object({ requestId: S })),
    },
  ],
  sockets: (['host', 'workspace'] as const).flatMap((scope) => [
    {
      id: 'team.runs',
      scope,
      service: 'po.hub',
      member: 'subagent_runs',
      kind: 'channel',
      direction: 'server-to-client',
      description: 'Subagent run channel payload.',
      input: TeamRunsSchema,
    },
    {
      id: 'team.catalog.channel',
      scope,
      service: 'po.hub',
      member: 'subagent_catalog',
      kind: 'channel',
      direction: 'server-to-client',
      description: 'Subagent catalog channel payload.',
      input: TeamCatalogSchema,
    },
  ]),
});
export default apiContracts;
