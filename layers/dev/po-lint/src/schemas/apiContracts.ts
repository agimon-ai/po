import { defineApiContract, jsonApiResponses } from '@agimon-ai/po-core/apiContracts';
import { Type } from 'typebox';

const S = Type.String();
const N = Type.Number();
const O = Type.Optional;
const literals = <T extends string>(values: T[]) => Type.Union(values.map((value) => Type.Literal(value)));

const Boundary = Type.Object({ boundary: S, files: N, startedAt: O(N) });
const Finding = Type.Object({
  key: S,
  path: S,
  line: O(N),
  anchor: O(S),
  ruleId: S,
  severity: literals(['error', 'warn']),
  message: S,
  reviewers: O(Type.Array(S)),
  delivery: literals(['sent', 'queued', 'held', 'requested']),
  code: O(S),
  context: O(Type.Array(Type.Object({ line: N, text: S }))),
  changed: O(Type.Boolean()),
});
const ViewSchema = Type.Object({
  reviewer: literals(['available', 'unavailable', 'disabled']),
  reviewing: Type.Array(Boundary),
  waiting: Type.Array(Boundary),
  reviewed: N,
  failed: N,
  lastReviewAt: O(N),
  findings: Type.Array(Finding),
});

/** The cockpit's view of this session's review, and the person's requests about it. */
export const apiContracts = defineApiContract({
  version: 1,
  http: [
    {
      id: 'lint.request',
      scope: 'session',
      basePath: 'lint',
      path: '/requests',
      method: 'POST',
      authentication: 'owner',
      description: 'Ask Po to fix the selected review findings, or to adjust the rules behind them.',
      body: {
        required: true,
        contentType: 'application/json',
        schema: Type.Object({
          kind: literals(['fix', 'rules']),
          keys: Type.Array(Type.String({ minLength: 1, maxLength: 128 }), { minItems: 1, maxItems: 200 }),
          comment: O(Type.String({ maxLength: 2000 })),
        }),
      },
      responses: jsonApiResponses(Type.Object({ requested: N })),
    },
  ],
  sockets: (['host', 'workspace'] as const).map((scope) => ({
    id: 'lint.channel',
    scope,
    service: 'po.hub',
    member: 'lint_review',
    kind: 'channel' as const,
    direction: 'server-to-client' as const,
    description: 'Code review view for one session in the hub frame payload property.',
    input: ViewSchema,
  })),
  dynamic: [],
});
export default apiContracts;
