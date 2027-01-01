import { defineApiContract, jsonApiResponses } from '@agimon-ai/po-core/apiContracts';
import { Type } from 'typebox';

const S = Type.String();
const N = Type.Number();
const O = Type.Optional;
const literals = <T extends string>(values: T[]) => Type.Union(values.map((value) => Type.Literal(value)));
const task = Type.Object({
  id: N,
  subject: S,
  description: O(S),
  activeForm: O(S),
  status: literals(['pending', 'in_progress', 'completed', 'failed']),
  blockedBy: Type.Array(N),
  owner: O(S),
  metadata: O(Type.Object({ focus: Type.Object({ day: O(S), window: O(N), rank: O(N) }) })),
  createdAt: O(S),
  updatedAt: O(S),
  completedAt: O(S),
  completionTransitionId: O(S),
  startedAt: O(S),
  delegation: O(
    Type.Object({
      runId: O(S),
      agent: O(S),
      identity: O(S),
      state: O(S),
      model: O(S),
      startedAt: O(S),
      endedAt: O(S),
      result: O(
        Type.Object({
          status: S,
          error: O(S),
          output: O(S),
          durationMs: O(N),
          toolCount: O(N),
        }),
      ),
    }),
  ),
  timebox: O(Type.Object({ window: S, shift: O(S), target: O(N), anchor: S, zone: S })),
  runs: O(Type.Object({ total: N, lastDoneAt: S, window: N, count: N })),
});
const tasks = Type.Array(task);
const requestId = Type.String({ minLength: 1, maxLength: 128 });
export const TasksPayloadSchema = Type.Object({
  tasks,
  rev: N,
  generation: O(S),
  preview: O(tasks),
  refreshRequestId: O(requestId),
  capabilities: O(
    Type.Object({
      version: Type.Literal(1),
      list: Type.Literal(true),
      detail: Type.Literal(true),
      relationships: Type.Literal(true),
      refresh: Type.Literal(true),
    }),
  ),
  summary: O(
    Type.Object({
      total: N,
      completed: N,
      inProgress: N,
      waiting: N,
      pending: N,
      failed: N,
      recurring: N,
      runningDelegations: N,
    }),
  ),
  paging: O(
    Type.Object({
      active: N,
      blocked: N,
      page: N,
      pages: N,
      offPage: N,
      previous: O(S),
      next: O(S),
      refreshed: O(Type.Boolean()),
      sequence: N,
      generation: S,
    }),
  ),
  error: O(Type.Literal('unavailable')),
});
const coverage = O(literals(['partial', 'complete']));
export const TaskReadPageSchema = Type.Object({
  coverage,
  generation: S,
  rev: N,
  items: tasks,
  summary: TasksPayloadSchema.properties.summary,
  total: O(N),
  next: O(S),
});
const paging = [
  { name: 'cursor', in: 'query', required: false, schema: S },
  { name: 'limit', in: 'query', required: false, schema: Type.Integer({ minimum: 1, maximum: 50 }) },
] as const;
const id = { name: 'id', in: 'path', required: true, schema: Type.Integer({ minimum: 1 }) } as const;
const route = { scope: 'session', basePath: 'task', method: 'GET', authentication: 'owner' } as const;
export const apiContracts = defineApiContract({
  version: 1,
  http: [
    {
      ...route,
      id: 'tasks.list',
      path: '/tasks',
      description: 'Page through one session task group.',
      parameters: [
        { name: 'group', in: 'query', required: true, schema: literals(['active', 'completed', 'recurring']) },
        ...paging,
      ],
      responses: jsonApiResponses(TaskReadPageSchema),
    },
    {
      ...route,
      id: 'tasks.detail',
      path: '/tasks/{id}',
      description: 'Read one session task.',
      parameters: [id],
      responses: jsonApiResponses(
        Type.Object({ generation: S, rev: N, coverage, task, blockerCount: N, dependantCount: N }),
      ),
    },
    {
      ...route,
      id: 'tasks.relations',
      path: '/tasks/{id}/relations',
      description: 'Read blockers or dependants of a session task.',
      parameters: [
        id,
        { name: 'direction', in: 'query', required: true, schema: literals(['blockers', 'dependants']) },
        ...paging,
      ],
      responses: jsonApiResponses(TaskReadPageSchema),
    },
  ],
  dynamic: [],
  sockets: (['host', 'workspace'] as const).flatMap((scope) => [
    {
      id: 'tasks.channel',
      scope,
      service: 'po.hub',
      member: 'task_graph',
      kind: 'channel' as const,
      direction: 'server-to-client' as const,
      description: 'Task graph channel payload.',
      input: TasksPayloadSchema,
    },
    {
      id: 'tasks.page',
      scope,
      service: 'po.hub',
      member: 'task_graph',
      kind: 'channel' as const,
      direction: 'client-to-server' as const,
      description: 'Refresh the graph or request the adjacent Activity page for this connection.',
      input: Type.Union([
        Type.Object({ action: Type.Literal('refresh'), requestId }),
        Type.Object({ continuation: Type.String({ maxLength: 96 }), generation: S, sequence: N }),
      ]),
    },
  ]),
});
export default apiContracts;
