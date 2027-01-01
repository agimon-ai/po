import { defineApiContract, jsonApiResponses } from '@agimon-ai/po-core/apiContracts';
import { PoApprovalPromptSchema } from '@agimon-ai/po-core/approval';
import { Type, type Static } from 'typebox';

import { VerifiedApprovalSchema } from './verifiedApproval';

export const VoiceApprovalCurrentSchema = Type.Intersect([
  PoApprovalPromptSchema,
  Type.Object({
    revision: Type.Integer({ minimum: 1 }),
  }),
]);

export const VoiceApprovalAnswerSchema = Type.Object({
  approvalId: Type.String({ minLength: 1, maxLength: 200 }),
  revision: Type.Integer({ minimum: 1 }),
  decision: Type.Union([Type.Literal('approved'), Type.Literal('denied')]),
  channel: Type.Literal('voice'),
});

/** `approval_withdraw` input. */
export const ApprovalWithdrawParametersSchema = Type.Object({
  id: Type.String({ minLength: 1, maxLength: 200, description: 'The approval id from the pending receipt.' }),
});

/** Shown before every label the agent adds, so the person can tell evidence from the original request. */
export const APPROVAL_EVIDENCE_LABEL = 'Agent evidence';
const EVIDENCE_LABEL_MAX = 60 - `${APPROVAL_EVIDENCE_LABEL}: `.length;

/** An optional self-contained HTML report (`.html` or `.htm`); session path rules apply on the merged card. */
const ApprovalReportParameterSchema = Type.Object(
  {
    path: Type.String({ minLength: 1, maxLength: 512, pattern: '\\.[hH][tT][mM][lL]?$' }),
    label: Type.String({ minLength: 1, maxLength: 60 }),
  },
  { additionalProperties: false },
);

/** `approval.folder` input. */
export const ApprovalFolderParametersSchema = Type.Object(
  { id: Type.String({ minLength: 1, maxLength: 200, description: 'The approval id from the pending receipt.' }) },
  { additionalProperties: false },
);

/** `approval.attachEvidence` input. Item limits here; the merged card is checked against the prompt schema. */
export const ApprovalEvidenceParametersSchema = Type.Object(
  {
    id: Type.String({ minLength: 1, maxLength: 200 }),
    note: Type.Optional(Type.String({ minLength: 1, maxLength: 300 })),
    details: Type.Optional(
      Type.Array(
        Type.Object(
          {
            label: Type.String({ minLength: 1, maxLength: EVIDENCE_LABEL_MAX }),
            value: Type.String({ minLength: 1, maxLength: 300 }),
          },
          { additionalProperties: false },
        ),
        { maxItems: 12 },
      ),
    ),
    artifacts: Type.Optional(
      Type.Array(
        Type.Object(
          {
            path: Type.String({ minLength: 1, maxLength: 512 }),
            label: Type.String({ minLength: 1, maxLength: EVIDENCE_LABEL_MAX }),
          },
          { additionalProperties: false },
        ),
        { maxItems: 8 },
      ),
    ),
    report: Type.Optional(ApprovalReportParameterSchema),
  },
  { additionalProperties: false },
);

/** Strict decision-only `approval.escalate` / `approval_escalate` input. Rejects unknown fields or executable payloads. */
export const ApprovalEscalateParametersSchema = Type.Object(
  {
    proposal: Type.String({
      minLength: 1,
      maxLength: 160,
      description: 'Short title describing the proposed risky decision.',
    }),
    target: Type.String({
      minLength: 1,
      maxLength: 300,
      description: 'What system, repository, customer, or scope is affected.',
    }),
    risk: Type.String({
      minLength: 1,
      maxLength: 300,
      description: 'Key risk, blast radius, or irreversibility impact for the person to weigh.',
    }),
    recommendation: Type.String({
      minLength: 1,
      maxLength: 600,
      description: 'Recommended decision and concise rationale.',
    }),
    impact: Type.Optional(
      Type.String({
        minLength: 1,
        maxLength: 300,
        description: 'What happens to the person or the work if this stays undecided.',
      }),
    ),
    tried: Type.Optional(
      Type.Array(Type.String({ minLength: 1, maxLength: 300 }), {
        maxItems: 5,
        description: 'What was already tried, shown as one row of at most 300 characters.',
      }),
    ),
    evidence: Type.Optional(
      Type.Object(
        {
          note: Type.Optional(Type.String({ minLength: 1, maxLength: 300 })),
          details: Type.Optional(
            Type.Array(
              Type.Object(
                {
                  label: Type.String({ minLength: 1, maxLength: EVIDENCE_LABEL_MAX }),
                  value: Type.String({ minLength: 1, maxLength: 300 }),
                },
                { additionalProperties: false },
              ),
              { maxItems: 8 },
            ),
          ),
          artifacts: Type.Optional(
            Type.Array(
              Type.Object(
                {
                  path: Type.String({ minLength: 1, maxLength: 512 }),
                  label: Type.String({ minLength: 1, maxLength: EVIDENCE_LABEL_MAX }),
                },
                { additionalProperties: false },
              ),
              { maxItems: 8 },
            ),
          ),
        },
        { additionalProperties: false },
      ),
    ),
    report: Type.Optional(ApprovalReportParameterSchema),
    taskId: Type.Optional(Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER })),
    dispatchKey: Type.Optional(Type.String({ pattern: '\\S', maxLength: 300 })),
    dormantSeatWorkspaceId: Type.Optional(Type.String({ pattern: '\\S', maxLength: 300 })),
    expiresAt: Type.Optional(
      Type.Integer({ minimum: 1, maximum: 8640000000000000, description: 'Decision deadline in Unix milliseconds.' }),
    ),
    idempotencyKey: Type.Optional(
      Type.String({
        minLength: 1,
        maxLength: 200,
        description: 'Optional deduplication key so retries do not create duplicate cards.',
      }),
    ),
  },
  { additionalProperties: false },
);

export type ApprovalEscalateParameters = Static<typeof ApprovalEscalateParametersSchema>;

export const apiContracts = defineApiContract({
  version: 1,
  http: [
    {
      id: 'approval.current',
      scope: 'session',
      basePath: 'approval',
      path: '/current',
      method: 'GET',
      authentication: 'owner',
      description: 'Read the one pending ask approval of this session, or null when there is none or more than one.',
      responses: jsonApiResponses(Type.Union([VoiceApprovalCurrentSchema, Type.Null()])),
    },
    {
      id: 'approval.answer',
      scope: 'session',
      basePath: 'approval',
      path: '/current',
      method: 'POST',
      authentication: 'owner',
      description: 'Answer the current ask approval through Voice. Human approvals are app-only.',
      body: { required: true, contentType: 'application/json', schema: VoiceApprovalAnswerSchema },
      responses: {
        ...jsonApiResponses(Type.Object({ answered: Type.Boolean() })),
        '400': { description: 'Invalid approval answer.' },
      },
    },
    {
      id: 'approval.approve',
      scope: 'host',
      basePath: 'approval',
      path: '/approve',
      method: 'POST',
      authentication: 'owner',
      description: 'Approve one card that needs a device check. A remote device must prove who holds it first.',
      body: { required: true, contentType: 'application/json', schema: VerifiedApprovalSchema },
      responses: {
        ...jsonApiResponses(Type.Object({ ok: Type.Boolean() })),
        '409': { description: 'The card changed. Review it again.' },
      },
    },
  ],
  sockets: [],
  dynamic: [],
});
export default apiContracts;
