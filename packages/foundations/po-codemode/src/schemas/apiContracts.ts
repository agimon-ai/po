import { defineApiContract, jsonApiResponses } from '@agimon-ai/po-core/apiContracts';
import { Type } from 'typebox';

const S = Type.String();
const N = Type.Number();
const B = Type.Boolean();
const O = Type.Optional;
const literals = <T extends string>(values: T[]) => Type.Union(values.map((value) => Type.Literal(value)));

export const BackgroundScriptOutcomeSchema = literals([
  'completed',
  'stopped',
  'failed',
  'timed-out',
  'approval-pending',
  'review-failed',
  'blocked',
]);

export const BackgroundScriptViewSchema = Type.Object({
  id: S,
  label: S,
  startedAt: S,
  status: literals(['running', 'reporting']),
  stopping: O(Type.Literal(true)),
  callsCount: O(N),
  lastCall: O(S),
  inspectable: O(B),
});

export const RecentBackgroundScriptViewSchema = Type.Object({
  id: S,
  label: S,
  startedAt: S,
  endedAt: S,
  expiresAt: S,
  outcome: BackgroundScriptOutcomeSchema,
  callsCount: O(N),
  lastCall: O(S),
  inspectable: B,
});

export const BackgroundScriptsPayloadSchema = Type.Object({
  scripts: Type.Array(BackgroundScriptViewSchema),
  recent: O(Type.Array(RecentBackgroundScriptViewSchema)),
});

const BackgroundScriptSummarySchema = Type.Object({
  id: S,
  label: S,
  startedAt: S,
  status: literals(['running', 'reporting', 'terminal']),
  stopping: O(Type.Literal(true)),
  endedAt: O(S),
  expiresAt: O(S),
  outcome: O(BackgroundScriptOutcomeSchema),
  callsCount: N,
  lastCall: O(S),
  inspectable: B,
});

const InspectRecordedCallSchema = Type.Object({
  name: S,
  tool: O(S),
  args: O(Type.Unknown()),
  ok: B,
  ms: N,
  error: O(S),
  resultText: O(S),
  resultTruncated: O(B),
  imageCount: O(N),
});

const InspectApprovalSchema = Type.Object({
  approvalId: S,
  name: S,
  repeat: O(B),
  reason: O(S),
});

const InspectRejectionSchema = Type.Object({
  operation: S,
  code: O(S),
  ran: B,
});

const InspectFailureSchema = Type.Object({
  kind: S,
  reason: S,
});

export const BackgroundScriptDetailSchema = Type.Union([
  Type.Object({
    unchanged: Type.Literal(true),
    rev: N,
    script: BackgroundScriptSummarySchema,
  }),
  Type.Object({
    unchanged: Type.Literal(false),
    rev: N,
    phase: literals(['live', 'terminal']),
    script: BackgroundScriptSummarySchema,
    code: S,
    codeTruncated: B,
    consoleTail: O(Type.Array(S)),
    outputText: O(S),
    outputTruncated: B,
    calls: Type.Array(InspectRecordedCallSchema),
    totalCalls: N,
    omittedCallsCount: N,
    callsTruncated: B,
    imageCount: N,
    logPath: O(S),
    approvals: O(Type.Array(InspectApprovalSchema)),
    omittedApprovalsCount: O(N),
    rejections: O(Type.Array(InspectRejectionSchema)),
    omittedRejectionsCount: O(N),
    failure: O(InspectFailureSchema),
  }),
]);

export const apiContracts = defineApiContract({
  version: 1,
  http: [
    {
      id: 'codemode.script.detail',
      scope: 'session',
      basePath: 'codemode',
      path: '/scripts/{scriptId}',
      method: 'GET',
      authentication: 'owner',
      description: 'Read allowlisted, bounded live or recently finished background script details for this session.',
      parameters: [
        {
          name: 'rev',
          in: 'query',
          required: false,
          schema: Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
        },
      ],
      responses: jsonApiResponses(BackgroundScriptDetailSchema),
    },
  ],
  sockets: (['host', 'workspace'] as const).map((scope) => ({
    id: 'codemode.background.channel',
    scope,
    service: 'po.hub',
    member: 'codemode_background',
    kind: 'channel',
    direction: 'server-to-client',
    description:
      "The session's running and recently finished background code-mode scripts, in the hub frame payload property.",
    input: BackgroundScriptsPayloadSchema,
  })),
  dynamic: [],
});
export default apiContracts;
