import { defineApiContract, jsonApiResponses } from '@agimon-ai/po-core/apiContracts';
import { Type } from 'typebox';

const S = Type.String();
const N = Type.Number();
const B = Type.Boolean();
const O = Type.Optional;
const literals = <T extends string>(values: T[]) => Type.Union(values.map((value) => Type.Literal(value)));
const Run = Type.Object({
  id: S,
  name: S,
  pid: N,
  command: S,
  cwd: S,
  interactive: B,
  backend: literals(['rmux', 'tmux', 'native']),
  state: literals(['running', 'completed']),
  promoted: B,
  startedAt: S,
  logPath: S,
  exit: O(
    Type.Object({
      reason: literals(['completed', 'failed', 'signaled', 'stopped', 'timed_out', 'launcher_error', 'backend_lost']),
      code: Type.Union([N, Type.Null()]),
      signal: Type.Union([S, Type.Null()]),
      terminationReason: O(
        literals([
          'timeout',
          'user_stop',
          'request_cancelled',
          'parent_session_cleanup',
          'owner_lost',
          'external_signal',
        ]),
      ),
      stopReason: O(S),
      finishedAt: S,
    }),
  ),
});
export const RunnerPayloadSchema = Type.Object({
  runs: Type.Array(Run),
  queuedSequences: O(
    Type.Array(Type.Object({ id: S, name: S, queuedAt: S, stageIndex: Type.Integer({ minimum: 0 }) })),
  ),
  scriptsActive: O(Type.Literal(true)),
  scriptsPresent: O(Type.Literal(true)),
  sessionDirectory: O(S),
  startFailure: O(Type.Object({ id: S, message: S, code: O(literals(['folder_missing', 'start_failed'])) })),
  stopFailure: O(Type.Object({ id: S, runId: S, message: S })),
});
export const RunnerLogSchema = Type.Object({
  runId: S,
  running: B,
  text: S,
  lineCount: N,
  totalLines: N,
  fileSize: N,
  completeBytes: N,
  path: S,
  exists: B,
  lineNumbers: O(Type.Array(N)),
  truncated: O(B),
  generation: O(S),
});
const streamCursor = { offset: O(N), generation: O(S), reset: O(B), ended: O(B), incomplete: O(B) };
export const RunnerAppendSchema = Type.Object({ lines: Type.Array(S), ...streamCursor, truncated: O(B) });
export const RunnerScreenSchema = Type.Object({ chunk: S, ...streamCursor });
export const RunnerOutputSchema = Type.Object({
  chunk: Type.String({ contentEncoding: 'base64' }),
  offset: Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
  reset: B,
  generation: O(S),
  exists: B,
  hasMore: B,
  ended: B,
  incomplete: O(B),
});
export const apiContracts = defineApiContract({
  version: 1,
  dynamic: [],
  http: [
    {
      id: 'runner.log',
      scope: 'session',
      basePath: 'runner',
      path: '/runners/{runId}/log',
      method: 'GET',
      authentication: 'owner',
      description: 'Read a runner log tail or literal substring search.',
      parameters: ['lines', 'grep', 'ignoreCase', 'contextLines'].map((name) => ({
        name,
        in: 'query',
        required: false,
        schema: S,
      })),
      responses: jsonApiResponses(RunnerLogSchema),
    },
    ...(['log', 'screen'] as const).map((kind) => ({
      id: `runner.${kind}.read`,
      scope: 'session' as const,
      basePath: 'runner',
      path: `/runners/{runId}/${kind}/read`,
      method: 'GET' as const,
      authentication: 'owner' as const,
      description: `Read at most 64 KiB of session-owned runner ${kind} bytes as base64. A completed runner remains readable; screen reads require an owned interactive multiplexer pane.`,
      parameters: [
        {
          name: 'from',
          in: 'query' as const,
          required: false,
          schema: Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
        },
        { name: 'generation', in: 'query' as const, required: false, schema: S },
      ],
      responses: jsonApiResponses(RunnerOutputSchema),
    })),
    ...(['log', 'screen'] as const).map((kind) => ({
      id: `runner.${kind}.stream`,
      scope: 'session' as const,
      basePath: 'runner',
      path: `/runners/{runId}/${kind}/stream`,
      method: 'GET' as const,
      authentication: 'owner' as const,
      description: `Follow runner ${kind}. SSE data is JSON; ping events carry empty data.`,
      parameters: [
        { name: 'from', in: 'query' as const, required: false, schema: N },
        { name: 'generation', in: 'query' as const, required: false, schema: S },
      ],
      responses: {
        '200': {
          description: 'Event stream.',
          contentType: 'text/event-stream',
          schema: S,
          events: {
            [kind === 'log' ? 'append' : 'screen']: kind === 'log' ? RunnerAppendSchema : RunnerScreenSchema,
            ping: Type.Literal(''),
          },
        },
        '404': { description: 'Runner unavailable.', schema: Type.Object({ error: S }) },
      },
    })),
    {
      id: 'runner.input',
      scope: 'session',
      basePath: 'runner',
      path: '/runners/{runId}/screen/input',
      method: 'POST',
      authentication: 'owner',
      description: 'Send text to an interactive runner.',
      body: {
        required: true,
        contentType: 'application/json',
        schema: Type.Object({ text: Type.String({ minLength: 1 }) }),
      },
      responses: jsonApiResponses(Type.Object({ delivered: Type.Literal(true) })),
    },
  ],
  sockets: (['host', 'workspace'] as const).map((scope) => ({
    id: 'runner.channel',
    scope,
    service: 'po.hub',
    member: 'runner_runs',
    kind: 'channel',
    direction: 'server-to-client',
    description: 'Runner channel payload in the hub frame payload property.',
    input: RunnerPayloadSchema,
  })),
});
export default apiContracts;
